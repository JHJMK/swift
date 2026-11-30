package remote

import (
	"strings"
	"testing"
)

func TestSettingsValidateS3(t *testing.T) {
	base := Settings{
		Enabled: true, Provider: ProviderS3,
		Bucket: "notes", AccessKey: "a", SecretKey: "s",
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
	settings := Settings{Enabled: true, Provider: ProviderS3, Bucket: "notes"}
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
	s := Settings{
		Enabled: true, Provider: ProviderS3, Bucket: " notes ",
		Prefix: "/vault/",
	}
	n := s.Normalized()
	if n.Bucket != "notes" || n.Prefix != "vault" {
		t.Fatalf("normalized: %+v", n)
	}
}

// A mirror of an earlier version to an NFS or SMB mount is turned off,
// while S3 and the app's own server stay as they are.
func TestSettingsMigratedFromShare(t *testing.T) {
	for _, provider := range []Provider{"nfs", "smb"} {
		s := Settings{Enabled: true, Provider: provider}
		got := s.Migrated()
		if got.Enabled || got.Provider != ProviderS3 {
			t.Fatalf("%s migrated to %+v", provider, got)
		}
	}
	for _, provider := range []Provider{ProviderS3, ProviderHTTP} {
		s := Settings{Enabled: true, Provider: provider}
		if got := s.Migrated(); !got.Enabled || got.Provider != provider {
			t.Fatalf("%s changed: %+v", provider, got)
		}
	}
}

// A server of one's own needs only a base address; a token is optional.
func TestSettingsValidateServer(t *testing.T) {
	base := Settings{Enabled: true, Provider: ProviderHTTP, ServerURL: "notes.example.com"}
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
	a := Settings{Enabled: true, Provider: ProviderHTTP, ServerURL: "https://notes.example.com/vault/"}
	b := Settings{Enabled: true, Provider: ProviderHTTP, ServerURL: "https://notes.example.com/vault"}
	if a.Target() != b.Target() {
		t.Fatalf("targets differ: %q %q", a.Target(), b.Target())
	}
	if !strings.Contains(a.Target(), "notes.example.com/vault") {
		t.Fatalf("target = %q", a.Target())
	}
	c := Settings{Enabled: true, Provider: ProviderHTTP, ServerURL: "https://other.example.com/vault"}
	if a.Target() == c.Target() {
		t.Fatal("another server has the same target")
	}
}

// Store builds the store of the chosen provider.
func TestSettingsStoreProvider(t *testing.T) {
	server, err := Settings{
		Enabled: true, Provider: ProviderHTTP, ServerURL: "https://notes.example.com",
	}.Store()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := server.(*ServerStore); !ok {
		t.Fatalf("store = %T", server)
	}
	s3, err := Settings{
		Enabled: true, Provider: ProviderS3, Bucket: "notes", AccessKey: "a", SecretKey: "s",
	}.Store()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := s3.(*S3Store); !ok {
		t.Fatalf("store = %T", s3)
	}
}
