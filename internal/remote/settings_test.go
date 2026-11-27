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

// A mirror of an earlier version to an NFS or SMB mount is turned off, as
// only S3 is offered now.
func TestSettingsMigratedFromShare(t *testing.T) {
	for _, provider := range []Provider{"nfs", "smb"} {
		s := Settings{Enabled: true, Provider: provider}
		got := s.Migrated()
		if got.Enabled || got.Provider != ProviderS3 {
			t.Fatalf("%s migrated to %+v", provider, got)
		}
	}
	s3 := Settings{Enabled: true, Provider: ProviderS3}
	if got := s3.Migrated(); !got.Enabled || got.Provider != ProviderS3 {
		t.Fatalf("S3 settings changed: %+v", got)
	}
}
