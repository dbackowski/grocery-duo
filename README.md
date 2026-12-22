# Grocery Duo

[![Testy](https://github.com/dbackowski/grocery-duo/actions/workflows/test.yml/badge.svg)](https://github.com/dbackowski/grocery-duo/actions/workflows/test.yml)

Wspólna lista zakupów dla domu. Zmiany jednej osoby od razu widać na telefonie drugiej, a w sklepie bez zasięgu aplikacja działa offline.

Grocery Duo to aplikacja webowa (PWA), którą instaluje się z Chrome na ekranie głównym telefonu. Nie trzeba Sklepu Play ani Android Studio. Całość to jeden program w Go z bazą SQLite.

## Funkcje

- **Wspólne listy:** jeden dom, dowolnie wiele list i osób. Druga osoba dołącza kodem zaproszenia.
- **Synchronizacja na żywo:** dodanie, odhaczenie albo usunięcie produktu od razu pojawia się u pozostałych.
- **Edycja:** przycisk ✏️ przy produkcie pozwala zmienić jego nazwę albo go usunąć.
- **Działy sklepu:** lista jest pogrupowana w kolejności chodzenia po sklepie. Popularne produkty mają dział od razu, także offline, a pozostałym dobiera go Claude. Można go zmienić pod ✏️, a aplikacja zapamięta zmianę.
- **Podpowiedzi:** przy wpisywaniu aplikacja podsuwa produkty, które już kupowaliście, i popularne. Działa też offline i bez polskich znaków.
- **Cofnij:** po usunięciu produktu, kupionych albo całej listy przez 8 sekund można to cofnąć.
- **Tryb zakupów:** 🛒 u góry sprawia, że ekran nie gaśnie w sklepie.
- **Offline:** zmiany zrobione bez zasięgu wyślą się same po jego odzyskaniu.
- **Dyktowanie:** 🎤 przy polu dodawania. Wystarczy powiedzieć np. „masło oraz mąka 2 kg do tego jajka”, a Claude rozbije to na osobne produkty. Przed dodaniem pokazuje się okno, w którym można je poprawić albo pominąć.
- **Lista z przepisu:** w przeglądarce wybierz „Udostępnij” → Grocery Duo albo wklej link w menu ⋯. Serwer pobiera stronę, Claude wyciąga składniki, a woda, sól, pieprz i zwykły cukier są domyślnie odznaczone.
- **Bez duplikatów:** gdy produkt jest już na liście, aplikacja zsumuje ilości (1 l + 200 ml = 1,2 l), a gdy jednostki do siebie nie pasują, doda go osobno. Przed zapisaniem można to zmienić.

## Uruchomienie lokalnie

Wymagane jest Go 1.26 lub nowsze.

```bash
go run .
```

Aplikacja będzie dostępna pod adresem http://localhost:8080, a dane trafią do pliku `grocery.db`. Dyktowanie i przepisy przez Claude działają tylko z ustawionym kluczem `ANTHROPIC_API_KEY`. Bez niego dyktowanie dzieli tekst prostymi regułami, import przepisów jest niedostępny, a działy mniej popularnych produktów trzeba ustawiać ręcznie.

Testy:

```bash
go test ./...
node e2e/app.test.mjs   # w przeglądarce, potrzebny Chrome
```

GitHub uruchamia oba testy przy każdym pushu.

## Konfiguracja

| Zmienna | Domyślnie | Opis |
|---|---|---|
| `PORT` | `8080` | Port serwera HTTP |
| `DB_PATH` | `grocery.db` | Ścieżka do pliku bazy SQLite |
| `MAX_HOUSEHOLDS` | `1` | Ile domów można założyć na serwerze. Po założeniu Waszego nikt obcy nie założy kolejnego. |
| `ANTHROPIC_API_KEY` | brak | Klucz do API Claude (dyktowanie, przepisy i działy) |

## Wdrożenie na Fly.io

Jeśli nazwa `grocery-duo` jest zajęta, zmień ją w `fly.toml`.

```bash
fly apps create grocery-duo
```
```bash
fly volumes create grocery_data --region fra --size 1
```
```bash
fly secrets set ANTHROPIC_API_KEY=…
```
```bash
fly deploy --ha=false
```

Baza leży na woluminie, więc aplikacja musi działać na **jednej** maszynie. Fly robi codzienne snapshoty woluminu. Gdy nikt nie korzysta z aplikacji, maszyna się usypia, a pierwsze otwarcie po przerwie trwa około sekundy dłużej.

## Instalacja na telefonie

1. Otwórz adres aplikacji w Chrome na Androidzie i wybierz menu ⋮ → „Zainstaluj aplikację”.
2. Pierwsza osoba wybiera „Nowy dom”. Kod zaproszenia znajdzie potem w menu ⋯.
3. Druga osoba wybiera „Mam kod zaproszenia” i go wpisuje.

## Jak to działa

- Logowanie odbywa się bez kont. Każdy telefon dostaje długoterminowe ciasteczko, a w bazie trzymany jest tylko jego skrót.
- Telefon trzyma dane lokalnie i wysyła zmiany do `POST /api/sync`. Przy konflikcie wygrywa nowsza zmiana.
- Serwer powiadamia pozostałe telefony o zmianach przez Server-Sent Events (`GET /api/events`).
- Do dyktowania i przepisów serwer używa Claude Haiku 5.5 ze structured outputs, a klucz API nigdy nie trafia do przeglądarki.
- Przy pobieraniu stron serwer odmawia łączenia z adresami prywatnymi i lokalnymi.

Szczegóły techniczne opisuje [`CLAUDE.md`](CLAUDE.md).
