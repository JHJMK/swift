package remote

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type serverRequest struct {
	method string
	path   string
	query  string
	auth   string
	body   string
}

type fakeServer struct {
	mu       sync.Mutex
	requests []serverRequest
	objects  map[string]string
	failNext int
}

func (f *fakeServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requests = append(f.requests, serverRequest{
		method: r.Method,
		path:   r.URL.Path,
		query:  r.URL.RawQuery,
		auth:   r.Header.Get("Authorization"),
		body:   string(body),
	})
	if f.failNext > 0 {
		f.failNext--
		w.WriteHeader(http.StatusBadGateway)
		io.WriteString(w, "restarting")
		return
	}
	if f.objects == nil {
		f.objects = map[string]string{}
	}
	switch r.Method {
	case http.MethodPut:
		f.objects[r.URL.Path] = string(body)
		w.WriteHeader(http.StatusOK)
	case http.MethodDelete:
		if _, ok := f.objects[r.URL.Path]; !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		delete(f.objects, r.URL.Path)
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func newTestServerStore(t *testing.T, url, token string) (*ServerStore, *fakeServer) {
	t.Helper()
	fake := &fakeServer{}
	server := httptest.NewServer(fake)
	t.Cleanup(server.Close)
	store, err := NewServerStore(Settings{
		Enabled:     true,
		Provider:    ProviderHTTP,
		ServerURL:   urlOrDefault(url, server.URL),
		ServerToken: token,
	})
	if err != nil {
		t.Fatal(err)
	}
	store.retryWait = func(int) time.Duration { return 0 }
	return store, fake
}

func urlOrDefault(url, fallback string) string {
	if url != "" {
		return strings.ReplaceAll(url, "{server}", fallback)
	}
	return fallback
}

// PutFile uploads the file's bytes under the escaped relative path, with
// the token.
func TestServerStorePutFile(t *testing.T) {
	store, fake := newTestServerStore(t, "", "secret-token")
	file := filepath.Join(t.TempDir(), "文档 一.md")
	if err := os.WriteFile(file, []byte("正文\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := store.PutFile(context.Background(), "知识库/文档 一.md", file); err != nil {
		t.Fatal(err)
	}
	if len(fake.requests) != 1 {
		t.Fatalf("requests = %+v", fake.requests)
	}
	req := fake.requests[0]
	if req.method != http.MethodPut || req.path != "/v1/files/知识库/文档 一.md" {
		t.Fatalf("request = %+v", req)
	}
	if req.auth != "Bearer secret-token" {
		t.Fatalf("auth = %q", req.auth)
	}
	if req.body != "正文\n" {
		t.Fatalf("body = %q", req.body)
	}
	if got := fake.objects["/v1/files/知识库/文档 一.md"]; got != "正文\n" {
		t.Fatalf("object = %q", got)
	}
}

// The base address may carry a path prefix, and a space is escaped on the
// wire.
func TestServerStoreBasePath(t *testing.T) {
	store, fake := newTestServerStore(t, "{server}/swift", "")
	file := filepath.Join(t.TempDir(), "a b.md")
	if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := store.PutFile(context.Background(), "a b.md", file); err != nil {
		t.Fatal(err)
	}
	if fake.requests[0].path != "/swift/v1/files/a b.md" {
		t.Fatalf("path = %q", fake.requests[0].path)
	}
	if store.Target() != "http:"+strings.TrimSuffix(store.base.String(), "/") {
		t.Fatalf("target = %q", store.Target())
	}
}

// Deleting a file that is not there is what a mirror wants, not an error.
func TestServerStoreDeleteMissing(t *testing.T) {
	store, _ := newTestServerStore(t, "", "")
	if err := store.Delete(context.Background(), "没有/这个.md"); err != nil {
		t.Fatalf("delete: %v", err)
	}
}

// The test connection writes and removes a probe object.
func TestServerStorePing(t *testing.T) {
	store, fake := newTestServerStore(t, "", "")
	if err := store.Ping(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(fake.requests) != 2 {
		t.Fatalf("requests = %+v", fake.requests)
	}
	for _, req := range fake.requests {
		if !strings.HasPrefix(req.path, "/v1/probe/") {
			t.Fatalf("probe path = %q", req.path)
		}
	}
	if fake.requests[0].method != http.MethodPut || fake.requests[0].body != "ok" {
		t.Fatalf("probe write = %+v", fake.requests[0])
	}
	if fake.requests[1].method != http.MethodDelete {
		t.Fatalf("probe delete = %+v", fake.requests[1])
	}
}

// A server restart in the middle of an upload is retried.
func TestServerStoreRetriesBadGateway(t *testing.T) {
	store, fake := newTestServerStore(t, "", "")
	fake.failNext = 1
	file := filepath.Join(t.TempDir(), "a.md")
	if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := store.PutFile(context.Background(), "a.md", file); err != nil {
		t.Fatal(err)
	}
	if len(fake.requests) != 2 {
		t.Fatalf("requests = %+v", fake.requests)
	}
}

// A refused request fails at once, with what the server said.
func TestServerStoreErrorStatus(t *testing.T) {
	fake := &fakeServer{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fake.mu.Lock()
		fake.requests = append(fake.requests, serverRequest{method: r.Method, path: r.URL.Path})
		fake.mu.Unlock()
		w.WriteHeader(http.StatusForbidden)
		io.WriteString(w, "token refused")
	}))
	defer server.Close()
	store, err := NewServerStore(Settings{
		Enabled: true, Provider: ProviderHTTP, ServerURL: server.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	store.retryWait = func(int) time.Duration { return 0 }
	file := filepath.Join(t.TempDir(), "a.md")
	if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	err = store.PutFile(context.Background(), "a.md", file)
	if err == nil || !strings.Contains(err.Error(), "403") || !strings.Contains(err.Error(), "token refused") {
		t.Fatalf("error = %v", err)
	}
	if len(fake.requests) != 1 {
		t.Fatalf("a refused request was retried: %+v", fake.requests)
	}
}
