package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// phone is one device talking to the server with its own cookie.
type phone struct {
	t      *testing.T
	url    string
	cookie *http.Cookie
}

func (p *phone) post(path string, body any) *http.Response {
	b, _ := json.Marshal(body)
	req, _ := http.NewRequest("POST", p.url+path, bytes.NewReader(b))
	if p.cookie != nil {
		req.AddCookie(p.cookie)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		p.t.Fatal(err)
	}
	for _, c := range res.Cookies() {
		if c.Name == cookieName {
			p.cookie = c
		}
	}
	return res
}

func (p *phone) sync(since int64, changes ...record) (rev int64, got []record) {
	res := p.post("/api/sync", map[string]any{"since": since, "changes": changes})
	if res.StatusCode != 200 {
		p.t.Fatalf("sync: %d", res.StatusCode)
	}
	var out struct {
		Rev     int64
		Changes []record
	}
	json.NewDecoder(res.Body).Decode(&out)
	return out.Rev, out.Changes
}

func item(id, name string, at int64) record {
	return record{ID: id, Kind: "item", Data: json.RawMessage(`{"name":"` + name + `"}`), UpdatedAt: at}
}

func TestSyncBetweenTwoPhones(t *testing.T) {
	db, err := openDB(filepath.Join(t.TempDir(), "t.db"))
	if err != nil {
		t.Fatal(err)
	}
	s := &server{db: db, maxHouseholds: 2}
	ts := httptest.NewServer(s.routes())
	defer ts.Close()

	me, wife, stranger := &phone{t: t, url: ts.URL}, &phone{t: t, url: ts.URL}, &phone{t: t, url: ts.URL}

	if res := me.post("/api/sync", map[string]any{}); res.StatusCode != 401 {
		t.Fatalf("no cookie: want 401, got %d", res.StatusCode)
	}

	var hh struct {
		InviteCode string `json:"invite_code"`
	}
	json.NewDecoder(me.post("/api/households", map[string]string{"name": "Dom"}).Body).Decode(&hh)
	if len(hh.InviteCode) != 8 {
		t.Fatalf("invite code: %q", hh.InviteCode)
	}
	if res := wife.post("/api/join", map[string]string{"code": "WRONG123"}); res.StatusCode != 403 {
		t.Fatalf("wrong code: want 403, got %d", res.StatusCode)
	}
	if res := wife.post("/api/join", map[string]string{"code": hh.InviteCode}); res.StatusCode != 200 {
		t.Fatalf("join: %d", res.StatusCode)
	}
	stranger.post("/api/households", map[string]string{"name": "Obcy"})

	// Every launch renews the cookie: browsers drop it after 400 days.
	meReq, _ := http.NewRequest("GET", ts.URL+"/api/me", nil)
	meReq.AddCookie(me.cookie)
	res, err := http.DefaultClient.Do(meReq)
	if err != nil {
		t.Fatal(err)
	}
	if c := res.Cookies(); len(c) != 1 || c[0].Value != me.cookie.Value || c[0].MaxAge != 400*24*3600 {
		t.Fatalf("cookie not renewed: %+v", c)
	}

	// Live updates: the wife listens while I add milk.
	req, _ := http.NewRequest("GET", ts.URL+"/api/events", nil)
	req.AddCookie(wife.cookie)
	stream, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	lines := bufio.NewScanner(stream.Body)
	lines.Scan() // ": hello"

	rev, _ := me.sync(0, item("milk", "mleko", 100))
	if rev != 1 {
		t.Fatalf("rev after first change: %d", rev)
	}
	event := make(chan string)
	go func() {
		for lines.Scan() {
			if strings.HasPrefix(lines.Text(), "data:") {
				event <- lines.Text()
				return
			}
		}
	}()
	select {
	case e := <-event:
		if e != "data: 1" {
			t.Fatalf("event: %q", e)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no live event")
	}

	_, got := wife.sync(0)
	if len(got) != 1 || got[0].ID != "milk" {
		t.Fatalf("wife sees: %+v", got)
	}

	// An older offline edit must not overwrite a newer one.
	me.sync(rev, item("milk", "mleko 2%", 300))
	wife.sync(rev, item("milk", "mleko stare", 200))
	_, got = me.sync(0)
	if string(got[0].Data) != `{"name":"mleko 2%"}` {
		t.Fatalf("last write should win: %s", got[0].Data)
	}

	// Deletes propagate as tombstones.
	del := item("milk", "mleko 2%", 400)
	del.Deleted = true
	rev, _ = wife.sync(0, del)
	if _, got = me.sync(rev - 1); len(got) != 1 || !got[0].Deleted {
		t.Fatalf("delete not synced: %+v", got)
	}

	// Households are isolated, even with the same record id.
	stranger.sync(0, item("milk", "cudze", 999))
	if _, got = me.sync(0); string(got[0].Data) == `{"name":"cudze"}` {
		t.Fatal("household leak")
	}
	if _, got = stranger.sync(0); len(got) != 1 {
		t.Fatalf("stranger sees: %+v", got)
	}

	// MAX_HOUSEHOLDS caps sign-ups.
	if res := (&phone{t: t, url: ts.URL}).post("/api/households", map[string]string{"name": "X"}); res.StatusCode != 403 {
		t.Fatalf("household cap: want 403, got %d", res.StatusCode)
	}

	// A database error is not a 401, which would log the phone out.
	db.Close()
	if res := me.post("/api/sync", map[string]any{}); res.StatusCode != 500 {
		t.Fatalf("broken database: want 500, got %d", res.StatusCode)
	}
}

func TestParseDictation(t *testing.T) {
	var sent map[string]any
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-api-key") != "k" {
			t.Errorf("api key header: %q", r.Header.Get("x-api-key"))
		}
		json.NewDecoder(r.Body).Decode(&sent)
		w.Write([]byte(`{"stop_reason":"end_turn","content":[{"type":"thinking","thinking":""},
			{"type":"text","text":"{\"items\":[\"masło\",\"mąka 2 kg\",\"jajka\"]}"}]}`))
	}))
	defer fake.Close()

	db, _ := openDB(filepath.Join(t.TempDir(), "t.db"))
	s := &server{db: db, maxHouseholds: 1, anthropicURL: fake.URL}
	ts := httptest.NewServer(s.routes())
	defer ts.Close()
	p := &phone{t: t, url: ts.URL}
	p.post("/api/households", map[string]string{"name": "Dom"})

	if res := p.post("/api/parse", map[string]string{"text": "x"}); res.StatusCode != 501 {
		t.Fatalf("no key: want 501, got %d", res.StatusCode)
	}
	s.anthropicKey = "k"
	res := p.post("/api/parse", map[string]string{"text": "masło oraz mąka 2kg do tego jajka"})
	var out struct{ Items []string }
	json.NewDecoder(res.Body).Decode(&out)
	if strings.Join(out.Items, "|") != "masło|mąka 2 kg|jajka" {
		t.Fatalf("items: %q", out.Items)
	}
	if sent["model"] != "claude-haiku-5-5" || sent["messages"].([]any)[0].(map[string]any)["content"] != "masło oraz mąka 2kg do tego jajka" {
		t.Fatalf("request: %v", sent)
	}
	if (&phone{t: t, url: ts.URL}).post("/api/parse", map[string]string{"text": "x"}).StatusCode != 401 {
		t.Fatal("parse must require login")
	}
}

func TestRecipe(t *testing.T) {
	page := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/blocked" {
			http.Error(w, "bots go away", 403)
			return
		}
		w.Write([]byte(`<html><head><script type="application/ld+json">{"@type":"Recipe","name":"Naleśniki",
			"recipeIngredient":["2 szklanki mąki","3 jajka","szczypta soli"]}</script><style>.x{}</style></head>
			<body><nav>Menu Menu Menu</nav><p>Długa historia o babci…</p></body></html>`))
	}))
	defer page.Close()

	var gotContent string
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct{ Messages []struct{ Content string } }
		json.NewDecoder(r.Body).Decode(&req)
		gotContent = req.Messages[0].Content
		text := `{"title":"Naleśniki","items":[
			{"product":"mąka pszenna","amount":"2 szklanki","staple":false,"match":2},
			{"product":"sól","amount":"","staple":true,"match":0},
			{"product":"jajka","amount":"3 szt.","staple":false,"match":7}]}`
		json.NewEncoder(w).Encode(map[string]any{"stop_reason": "end_turn",
			"content": []map[string]string{{"type": "text", "text": text}}})
	}))
	defer fake.Close()

	db, _ := openDB(filepath.Join(t.TempDir(), "t.db"))
	// The test page lives on 127.0.0.1, which the production fetcher refuses.
	s := &server{db: db, maxHouseholds: 1, anthropicURL: fake.URL, anthropicKey: "k", fetcher: http.DefaultClient}
	ts := httptest.NewServer(s.routes())
	defer ts.Close()
	p := &phone{t: t, url: ts.URL}
	p.post("/api/households", map[string]string{"name": "Dom"})

	res := p.post("/api/recipe", map[string]string{"url": page.URL + "/nalesniki"})
	type result struct {
		Title string
		Items []recipeItem
	}
	var out result
	json.NewDecoder(res.Body).Decode(&out)
	if res.StatusCode != 200 || out.Title != "Naleśniki" || len(out.Items) != 3 || !out.Items[1].Staple ||
		out.Items[0].Name != "mąka pszenna 2 szklanki" || out.Items[1].Name != "sól" {
		t.Fatalf("recipe: %d %+v", res.StatusCode, out)
	}
	if out.Items[0].ExistingID != "" {
		t.Fatalf("no list sent, so nothing can match: %+v", out.Items[0])
	}
	if !strings.Contains(gotContent, "recipeIngredient") || strings.Contains(gotContent, "babci") {
		t.Fatalf("Claude should get only the JSON-LD, got: %s", gotContent)
	}

	// With the current list: Claude sees it numbered, its match comes back as our id,
	// and a position that is not on the list is dropped.
	res = p.post("/api/recipe", map[string]any{"url": page.URL + "/nalesniki",
		"existing": []map[string]string{{"id": "a", "name": "mleko 1 l"}, {"id": "b", "name": "mąka\n1 kg"}}})
	out = result{}
	json.NewDecoder(res.Body).Decode(&out)
	if !strings.Contains(gotContent, "1. mleko 1 l\n2. mąka 1 kg\n") || !strings.Contains(gotContent, "recipeIngredient") {
		t.Fatalf("Claude should get the list and the recipe, got: %s", gotContent)
	}
	if len(out.Items) != 3 || out.Items[0].ExistingID != "b" {
		t.Fatalf("match: %+v", out.Items)
	}
	if out.Items[1].ExistingID != "" || out.Items[2].ExistingID != "" {
		t.Fatalf("unmatched or out of range: %+v", out.Items[1:])
	}

	// A blocked page with only the link shared: error. With the recipe text shared too: use the text.
	if res := p.post("/api/recipe", map[string]string{"url": page.URL + "/blocked", "text": page.URL + "/blocked"}); res.StatusCode != 502 {
		t.Fatalf("blocked page: want 502, got %d", res.StatusCode)
	}
	text := "Sernik: 1 kg twarogu, 5 jajek, 200 g cukru, 100 g masła, olejek waniliowy " + page.URL + "/blocked"
	if res := p.post("/api/recipe", map[string]string{"url": page.URL + "/blocked", "text": text}); res.StatusCode != 200 || gotContent != text {
		t.Fatalf("blocked page with text: %d, Claude got %q", res.StatusCode, gotContent)
	}

	// The production fetcher must not reach internal addresses.
	s.fetcher = safeFetcher()
	if _, err := s.fetchPage(t.Context(), page.URL); !errors.Is(err, errBlocked) {
		t.Fatalf("loopback fetch: want errBlocked, got %v", err)
	}
	if _, err := s.fetchPage(t.Context(), "file:///etc/passwd"); err == nil {
		t.Fatal("file:// must be refused")
	}
}

func TestDepartments(t *testing.T) {
	var gotContent string
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct{ Messages []struct{ Content string } }
		json.NewDecoder(r.Body).Decode(&req)
		gotContent = req.Messages[0].Content
		text := `{"items":[{"n":2,"department":"sypkie"},{"n":1,"department":"nabial"},{"n":9,"department":"chemia"}]}`
		json.NewEncoder(w).Encode(map[string]any{"stop_reason": "end_turn",
			"content": []map[string]string{{"type": "text", "text": text}}})
	}))
	defer fake.Close()

	db, _ := openDB(filepath.Join(t.TempDir(), "t.db"))
	s := &server{db: db, maxHouseholds: 1, anthropicURL: fake.URL, anthropicKey: "k"}
	ts := httptest.NewServer(s.routes())
	defer ts.Close()
	p := &phone{t: t, url: ts.URL}
	p.post("/api/households", map[string]string{"name": "Dom"})

	res := p.post("/api/departments", map[string]any{"names": []string{"mleko", "mąka\npszenna", "coś"}})
	var out struct{ Departments map[string]string }
	json.NewDecoder(res.Body).Decode(&out)
	if gotContent != "1. mleko\n2. mąka pszenna\n3. coś\n" {
		t.Fatalf("Claude got %q", gotContent)
	}
	if len(out.Departments) != 2 || out.Departments["mleko"] != "nabial" || out.Departments["mąka\npszenna"] != "sypkie" {
		t.Fatalf("departments: %d %v", res.StatusCode, out.Departments)
	}
	if res := p.post("/api/departments", map[string]any{"names": []string{}}); res.StatusCode != 400 {
		t.Fatalf("no names: want 400, got %d", res.StatusCode)
	}

	// A product's department syncs like any other record.
	now := time.Now().UnixMilli()
	_, got := p.sync(0, record{ID: "dept:mąka pszenna", Kind: "dept", Data: json.RawMessage(`{"dept":"sypkie"}`), UpdatedAt: now})
	if len(got) != 1 || got[0].ID != "dept:mąka pszenna" || got[0].Kind != "dept" {
		t.Fatalf("dept record: %+v", got)
	}
}
