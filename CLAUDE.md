# Grocery Duo

Wspólna lista zakupów dla domu (robiona z myślą o dwóch telefonach, działa dla dowolnej liczby osób).
PWA z polskim interfejsem, serwowana przez jeden program w Go z bazą SQLite, hosting na Fly.io.

## Struktura

- `main.go`: cały serwer, czyli API, logowanie, synchronizacja i SSE; wbudowuje pliki z `web/`
- `main_test.go`: test synchronizacji od początku do końca (dwa telefony i obcy dom)
- `web/`: aplikacja PWA w zwykłym JS, bez kroku budowania (`app.js`, `sw.js`, `manifest.json`)
- `e2e/app.test.mjs`: test aplikacji w headless Chrome przez protokół DevTools; odpowiedzi AI są podstawione w stronie
- `.github/workflows/test.yml`: oba testy przy każdym pushu

## Jak to działa

- **Logowanie:** bez kont. `POST /api/households` tworzy dom i zwraca 8-znakowy
  kod zaproszenia, a `POST /api/join` z tym kodem dodaje urządzenie. Każde urządzenie
  dostaje ciasteczko HttpOnly na 400 dni (limit Chrome), które `GET /api/me` odnawia przy każdym
  uruchomieniu; w bazie trzymamy tylko jego skrót sha256.
  Po 401 `logout` zostawia listy w telefonie i podpowiada kod. `enter` wysyła je ponownie,
  a gdy to inny dom, najpierw pyta.
  `MAX_HOUSEHOLDS` (domyślnie 1) ogranicza zakładanie domów, a nieudane próby dołączenia
  są ograniczone do 20 na minutę.
- **Synchronizacja:** serwer to prosty magazyn rekordów (tabela `records`: id, kind `list|item|dept`,
  `data` w JSON). Klient sam nadaje UUID, trzyma wszystko w localStorage i kolejkuje
  zmiany w `pending`. `POST /api/sync {since, changes}` zapisuje zmiany i zwraca
  wszystko z `rev > since`. Każdy dom ma własny, rosnący licznik `rev`.
  - Konflikty: wygrywa cały rekord z nowszym `updated_at` (czas klienta w ms). `put` daje zawsze czas późniejszy
    niż w zastępowanej wersji, więc różnica zegarów nie gubi zmian. Rekord bez zmiany w `pending` przyjmuje wersję serwera.
  - Jeden za duży rekord (ponad 4 KB) odrzuca całą partię, dlatego `put` skraca nazwy do 200 znaków.
  - Usunięcie oznacza ustawienie `deleted = 1`; wiersze nie są kasowane. Korzystają z tego „Cofnij” (`remove`)
    i podpowiedzi przy wpisywaniu (`suggest`: historia według częstości, potem `COMMON`;
    nazwy złożone z kilku znanych produktów, np. „mleko masło chleb”, odsiewa `partsOf`).
  - Serwer przyjmuje do 500 zmian naraz, więc klient wysyła zaległe partiami (`BATCH`).
- **Na żywo:** `GET /api/events` to SSE. Po każdej zmianie wysyła `data: <rev>`, a
  klient wtedy robi synchronizację.
- **Offline:** `sw.js` serwuje aplikację z pamięci podręcznej (stale-while-revalidate).
  Gdy w tle przyjdzie zmieniony plik, `sw.js` wysyła stronom `update`, a aplikacja proponuje odświeżenie.

Produkty są w `render()` grupowane według działów, a w dziale sortowane alfabetycznie (po polsku); kupione
zostają na dole, bez podziału. Dodany lub zmieniony produkt jest przewijany na ekran i podświetlany (`show`).

**Działy:** klucze są w `DEPTS` w `app.js` (nazwy i kolejność) oraz w `departmentsSchema` w `main.go`, zmieniaj oba.
Dział należy do nazwy produktu bez ilości, a nie do pozycji na liście: rekord kind `dept`, id `dept:<produkt>`,
dane `{dept}`. Dzięki temu dom go pamięta, także offline, a zapis działu nie nadpisze odhaczenia z drugiego telefonu.
Popularne produkty mają dział od razu, z wbudowanego słowniczka `COMMON` (rekord `dept` ma pierwszeństwo).
Logi Claude (`parse:`, `recipe:`, `departments:`) podają same liczby i czas, bez nazw produktów.
Po każdej synchronizacji `classify` pyta o nieznane produkty `POST /api/departments` (Claude); ręczny wybór jest pod ✏️.
Bez klucza AI nieznane produkty są w „Inne”, a gdy wszystkie produkty tam są, lista nie ma nagłówków.

**Tryb zakupów (🛒):** Screen Wake Lock, włączany ręcznie, gaśnie po 30 minutach bez dotknięcia ekranu.

Dane produktu: `{list_id, name, checked, added}`. Dane listy: `{name, added}`.

## Polecenia

```sh
export GOCACHE=$TMPDIR/gocache   # potrzebne w piaskownicy Claude
go test ./...
node e2e/app.test.mjs            # test w przeglądarce (headless Chrome, bez npm); SHOTS=katalog zapisuje zrzuty
go run .                         # http://localhost:8080, baza w ./grocery.db
fly deploy
```

## Plan

1. MVP, gotowe: listy, produkty, kod zaproszenia, synchronizacja na żywo, tryb offline.
2. Dyktowanie, gotowe: Web Speech API (`pl-PL`) → `POST /api/parse` (Claude Haiku 5.5,
   structured outputs, klucz w sekrecie `ANTHROPIC_API_KEY`) → okno potwierdzenia, w którym
   można poprawić lub odznaczyć produkty. Bez klucza albo przy błędzie klient dzieli tekst
   regułami (`splitSpoken` w `app.js`: „i”, „oraz”, „do tego”, „plus”…).
3. Lista z przepisu, gotowe: `share_target` w manifeście (Android „Udostępnij” → `/?text=…&url=…`)
   albo link wklejony w menu ⋯ → `POST /api/recipe`. Serwer pobiera stronę przez `safeFetcher`
   (blokuje adresy prywatne i lokalne przy łączeniu, limit 15 s i 3 MB). Do Claude wysyła bloki
   JSON-LD z `recipeIngredient`, a gdy ich nie ma, tekst strony. Jeśli strona blokuje boty,
   a udostępniony tekst ma treść, używa tego tekstu. Produkty z `staple: true` (tylko woda, sól, pieprz i zwykły cukier; decyduje model)
   są w oknie potwierdzenia domyślnie odznaczone.
   - **Składnik już na liście:** klient wysyła bieżącą listę w `existing: [{id, name}]`, Claude dostaje ją
     ponumerowaną i zwraca `match` (numer albo 0), a serwer
     sprawdza zakres i zamienia numer na `existing_id`. Schemat celowo jest stały: API kompiluje każdy nowy
     schemat, więc `enum` z ID spowalniałby każdy import.
   - Gdy Claude nic nie dopasuje (a także przy dyktowaniu i wpisywaniu), `onList` w `app.js` porównuje nazwy bez ilości.
   - Ilości sumuje klient (`total`, jednostki w `UNITS`), nie model. Domyślny wybór w oknie (`matchItem`):
     zgodne jednostki → Zwiększ ilość; na liście brak ilości → Dopisz ilość; kupione → Kup znowu (te trzy zmieniają
     istniejący rekord); niezgodne → Dodaj osobno, bez opcji zwiększania; `staple` albo brak ilości w przepisie → Pomiń.
4. Działy sklepu, gotowe (opis wyżej).
5. Pomysły: zdjęcie przepisu (model z obsługą obrazów),
   kopie zapasowe przez Litestream.
