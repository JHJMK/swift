package remote

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestSettingsValidateS3(t *testing.T) {
	base := S3Settings{
		Enabled: true,
		Bucket:  "notes", AccessKey: "a", SecretKey: "s",
	}
	if err := base.Validate(); err != nil {
		t.Fatalf("valid settings: %v", err)
	}
	missing := base
	missing.AccessKey = ""
	if err := missing.Validate(); err == nil || !strings.Contains(err.Error(), "Access Key") {
		t.Fatalf("missing key: %v", err)
	}
	badPrefix := base
	badPrefix.Prefix = "a/../b"
	if err := badPrefix.Validate(); err == nil {
		t.Fatal("a prefix climbing out of the bucket was accepted")
	}
	badEndpoint := base
	badEndpoint.Endpoint = "ftp://example.com"
	if err := badEndpoint.Validate(); err == nil {
		t.Fatal("an ftp endpoint was accepted")
	}
}

// Changing the region changes the Amazon endpoint, and so the remote the
// manifest belongs to.
func TestSettingsTargetFollowsRegion(t *testing.T) {
	settings := S3Settings{Enabled: true, Bucket: "notes"}
	east := settings.WithDefaults()
	west := settings.WithDefaults()
	west.Region = "eu-west-1"
	if east.Target() == west.Target() {
		t.Fatalf("targets are both %q", east.Target())
	}
	if !strings.Contains(west.Target(), "eu-west-1") {
		t.Fatalf("target %q does not name the region endpoint", west.Target())
	}
}

// Spaces around the settings go, and a prefix's slashes do.
func TestSettingsNormalized(t *testing.T) {
	s := S3Settings{
		Enabled: true, Bucket: " notes ",
		Prefix: "/vault/",
	}
	n := s.Normalized()
	if n.Bucket != "notes" || n.Prefix != "vault" {
		t.Fatalf("normalized: %+v", n)
	}
}

// The single-remote settings of earlier versions become the matching
// independent block: S3 or the server, while an NFS or SMB mount turns
// off (that provider is no longer offered).
func TestSettingsMigrateFromLegacyJSON(t *testing.T) {
	for _, provider := range []Provider{"nfs", "smb"} {
		var s Settings
		raw := `{"enabled":true,"provider":"` + string(provider) + `","intervalSeconds":30,"manual":true}`
		if err := json.Unmarshal([]byte(raw), &s); err != nil {
			t.Fatal(err)
		}
		if s.AnyEnabled() {
			t.Fatalf("%s stayed on: %+v", provider, s)
		}
		if s.S3.IntervalSeconds != 30 || !s.S3.Manual {
			t.Fatalf("%s timing changed: %+v", provider, s.S3)
		}
	}

	var s3 Settings
	if err := json.Unmarshal([]byte(`{"enabled":true,"provider":"s3","intervalSeconds":30,"bucket":"notes","accessKey":"a","secretKey":"s"}`), &s3); err != nil {
		t.Fatal(err)
	}
	if !s3.S3.Enabled || s3.Server.Enabled || s3.S3.Bucket != "notes" || s3.S3.IntervalSeconds != 30 {
		t.Fatalf("s3 legacy settings: %+v", s3)
	}

	var http Settings
	if err := json.Unmarshal([]byte(`{"enabled":true,"provider":"http","manual":true,"serverUrl":"https://notes.example.com","serverToken":"tok"}`), &http); err != nil {
		t.Fatal(err)
	}
	if !http.Server.Enabled || http.S3.Enabled || http.Server.ServerURL != "https://notes.example.com" || !http.Server.Manual {
		t.Fatalf("server legacy settings: %+v", http)
	}
}

// S3 and the server have their own switches: either may be on alone, and
// both may run at once.
func TestSettingsTwoRemotesIndependent(t *testing.T) {
	s := Settings{
		S3:     S3Settings{Enabled: true, Bucket: "notes", AccessKey: "a", SecretKey: "s"},
		Server: ServerSettings{Enabled: true, ServerURL: "https://notes.example.com"},
	}
	if err := s.Validate(); err != nil {
		t.Fatal(err)
	}
	remotes, err := s.Remotes()
	if err != nil {
		t.Fatal(err)
	}
	if len(remotes) != 2 || remotes[0].Provider != ProviderS3 || remotes[1].Provider != ProviderHTTP {
		t.Fatalf("remotes = %+v", remotes)
	}
	only := s
	only.S3.Enabled = false
	remotes, err = only.Remotes()
	if err != nil || len(remotes) != 1 || remotes[0].Provider != ProviderHTTP {
		t.Fatalf("only the server on: %+v, %v", remotes, err)
	}
	only.Server.Enabled = false
	if only.AnyEnabled() {
		t.Fatal("both switched off still counts as enabled")
	}
	if rs, err := only.Remotes(); err != nil || len(rs) != 0 {
		t.Fatalf("a remote was listed while both are off: %+v, %v", rs, err)
	}
}

// The two blocks survive a JSON round trip unchanged.
func TestSettingsTwoRemotesJSON(t *testing.T) {
	s := Settings{
		S3:     S3Settings{Enabled: true, Bucket: "notes", AccessKey: "a", SecretKey: "s", IntervalSeconds: 30},
		Server: ServerSettings{Enabled: true, ServerURL: "https://notes.example.com", ServerToken: "tok", Manual: true},
	}
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	var back Settings
	if err := json.Unmarshal(b, &back); err != nil {
		t.Fatal(err)
	}
	if back != s {
		t.Fatalf("round trip gave %+v, want %+v (json %s)", back, s, b)
	}
}

// A server of one's own needs only a base address; a token is optional.
func TestSettingsValidateServer(t *testing.T) {
	base := ServerSettings{Enabled: true, ServerURL: "notes.example.com"}
	if err := base.Validate(); err != nil {
		t.Fatalf("valid server: %v", err)
	}
	empty := base
	empty.ServerURL = ""
	if err := empty.Validate(); err == nil {
		t.Fatal("a server without an address was accepted")
	}
	bad := base
	bad.ServerURL = "ftp://notes.example.com"
	if err := bad.Validate(); err == nil {
		t.Fatal("an ftp server was accepted")
	}
	query := base
	query.ServerURL = "https://notes.example.com/?token=1"
	if err := query.Validate(); err == nil {
		t.Fatal("a server address with a query was accepted")
	}
}

// The server's address and path make the manifest's target.
func TestSettingsServerTarget(t *testing.T) {
	a := ServerSettings{Enabled: true, ServerURL: "https://notes.example.com/vault/"}
	b := ServerSettings{Enabled: true, ServerURL: "https://notes.example.com/vault"}
	if a.Target() != b.Target() {
		t.Fatalf("targets differ: %q %q", a.Target(), b.Target())
	}
	if !strings.Contains(a.Target(), "notes.example.com/vault") {
		t.Fatalf("target = %q", a.Target())
	}
	c := ServerSettings{Enabled: true, ServerURL: "https://other.example.com/vault"}
	if a.Target() == c.Target() {
		t.Fatal("another server has the same target")
	}
}

// FS builds the file system of the chosen provider.
func TestSettingsFSProvider(t *testing.T) {
	server, err := ServerSettings{
		Enabled: true, ServerURL: "https://notes.example.com",
	}.FS()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := server.(*ServerStore); !ok {
		t.Fatalf("store = %T", server)
	}
	s3, err := S3Settings{
		Enabled: true, Bucket: "notes", AccessKey: "a", SecretKey: "s",
	}.FS()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := s3.(*S3Store); !ok {
		t.Fatalf("store = %T", s3)
	}
}
