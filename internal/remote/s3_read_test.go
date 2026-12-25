package remote

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
)

func TestS3ListAndOpen(t *testing.T) {
	objects := map[string]string{
		"/notes/vault/知识库/一.md":   "one",
		"/notes/vault/知识库/子/二.md": "two",
		"/notes/vault/知识库/三.md":   "three",
	}
	var mu sync.Mutex
	var queries []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 Credential=") {
			http.Error(w, "unsigned", http.StatusForbidden)
			return
		}
		if r.Method == http.MethodGet && r.URL.Query().Get("list-type") == "2" {
			mu.Lock()
			queries = append(queries, r.URL.RawQuery)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/xml")
			if r.URL.Query().Get("continuation-token") == "" {
				io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>next+token/=</NextContinuationToken>
  <Contents><Key>vault/知识库/一.md</Key><Size>3</Size></Contents>
  <Contents><Key>vault/知识库/子/二.md</Key><Size>3</Size></Contents>
  <Contents><Key>vault/知识库/空/</Key><Size>0</Size></Contents>
</ListBucketResult>`)
				return
			}
			if r.URL.Query().Get("continuation-token") == "next+token/=" {
				io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <IsTruncated>false</IsTruncated>
  <Contents><Key>vault/知识库/三.md</Key><Size>5</Size></Contents>
</ListBucketResult>`)
				return
			}
			http.Error(w, "bad token", http.StatusBadRequest)
			return
		}
		if r.Method == http.MethodGet {
			if body, ok := objects[r.URL.Path]; ok {
				w.Header().Set("Content-Length", "3")
				_, _ = io.WriteString(w, body)
				return
			}
			http.NotFound(w, r)
			return
		}
		http.Error(w, "method", http.StatusMethodNotAllowed)
	}))
	defer server.Close()

	store := newTestS3Store(t, server)
	paths, err := store.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !sort.StringsAreSorted(paths) || strings.Join(paths, ",") != "知识库/一.md,知识库/三.md,知识库/子/二.md" {
		t.Fatalf("List = %v", paths)
	}
	mu.Lock()
	gotQueries := append([]string(nil), queries...)
	mu.Unlock()
	if len(gotQueries) != 2 {
		t.Fatalf("list queries = %v", gotQueries)
	}
	if !strings.Contains(gotQueries[0], "list-type=2") || !strings.Contains(gotQueries[0], "prefix=vault%2F") {
		t.Fatalf("first query = %q", gotQueries[0])
	}
	if !strings.Contains(gotQueries[1], "continuation-token=next%2Btoken%2F%3D") {
		t.Fatalf("second query = %q", gotQueries[1])
	}

	rc, err := store.Open(context.Background(), "知识库/子/二.md")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(rc)
	_ = rc.Close()
	if string(body) != "two" {
		t.Fatalf("Open = %q", body)
	}
	if _, err := store.Open(context.Background(), "没有.md"); err == nil {
		t.Fatal("Open of a missing object succeeded")
	}
}
