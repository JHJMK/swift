// Package remote mirrors a vault to an S3 bucket, and to a server of the
// app's own speaking a small HTTP API. Both backends implement FS, the
// remote file system layer the engine writes through.
//
// The mirror is one-way, from the vault to the remote. The engine keeps a
// manifest of what it has sent (size, modification time and content hash
// of each file) in the vault's .swift folder, so it uploads a file when
// it appears or changes, however long ago it was first synced, and
// deletes it from the remote when it goes from the vault. A file moved to
// the trash is kept on the remote until it is deleted from the trash for
// good.
package remote

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
)

// Provider is the kind of remote the vault is mirrored to. An earlier
// version could mirror to an NFS or SMB mount, whose settings are turned
// off when they are read.
type Provider string

const (
	ProviderS3   Provider = "s3"
	ProviderHTTP Provider = "http"
)

// DefaultInterval is how often the engine checks the vault for changes
// when a remote's IntervalSeconds leaves it unset.
const DefaultInterval = 15 * time.Second

// defaultSharePrefix is where shared files sit in the share bucket when
// the settings leave the prefix empty.
const defaultSharePrefix = "share"

// Settings is the remote sync configuration, saved with the app's other
// settings. S3 and a server of one's own are independent remotes: each
// has its own switch, fields and automatic sync timing, and both may be
// on at once.
type Settings struct {
	S3     S3Settings     `json:"s3,omitzero"`
	Server ServerSettings `json:"server,omitzero"`
}

// S3Settings is the S3-compatible remote.
type S3Settings struct {
	Enabled bool `json:"enabled,omitempty"`
	// IntervalSeconds is how often the vault is checked for changes.
	IntervalSeconds int `json:"intervalSeconds,omitempty"`
	// Manual turns automatic syncing off: only a press of 立即同步 uploads
	// and deletes. Purging from the trash still removes remote copies at
	// once, as the explicit destructive action it is.
	Manual bool `json:"manual,omitempty"`

	Endpoint     string `json:"endpoint,omitempty"`
	Region       string `json:"region,omitempty"`
	Bucket       string `json:"bucket,omitempty"`
	Prefix       string `json:"prefix,omitempty"`
	AccessKey    string `json:"accessKey,omitempty"`
	SecretKey    string `json:"secretKey,omitempty"`
	SessionToken string `json:"sessionToken,omitempty"`
	// PathStyle asks for https://host/bucket/key rather than
	// https://bucket.host/key. Self-hosted stores such as MinIO usually
	// need it.
	PathStyle bool `json:"pathStyle,omitempty"`

	// ShareBucket is where exported PDFs are published. It uses the
	// service and credentials above, so the backup bucket can stay
	// private. Empty turns sharing off.
	ShareBucket string `json:"shareBucket,omitempty"`
	// SharePrefix is the key prefix shared PDFs are stored under.
	SharePrefix string `json:"sharePrefix,omitempty"`
}

// ServerSettings is a server of one's own, which speaks the app's HTTP
// API instead of S3.
type ServerSettings struct {
	Enabled bool `json:"enabled,omitempty"`
	// IntervalSeconds is how often the vault is checked for changes.
	IntervalSeconds int  `json:"intervalSeconds,omitempty"`
	Manual          bool `json:"manual,omitempty"`

	// ServerURL is the base address of the server.
	ServerURL string `json:"serverUrl,omitempty"`
	// ServerToken is the bearer token the server expects, if it asks for
	// one.
	ServerToken string `json:"serverToken,omitempty"`
}

// Remote is one switched-on remote: the store its settings build, and
// the schedule it runs at.
type Remote struct {
	Provider Provider
	FS       FS
	Interval time.Duration
	Manual   bool
}

// Remotes validates the switched-on remotes and builds their stores.
func (s Settings) Remotes() ([]Remote, error) {
	s = s.Normalized()
	var out []Remote
	if s.S3.Enabled {
		store, err := s.S3.FS()
		if err != nil {
			return nil, errors.New("S3：" + err.Error())
		}
		out = append(out, Remote{Provider: ProviderS3, FS: store, Interval: s.S3.Interval(), Manual: s.S3.Manual})
	}
	if s.Server.Enabled {
		store, err := s.Server.FS()
		if err != nil {
			return nil, errors.New("自建服务：" + err.Error())
		}
		out = append(out, Remote{Provider: ProviderHTTP, FS: store, Interval: s.Server.Interval(), Manual: s.Server.Manual})
	}
	return out, nil
}

// AnyEnabled reports whether at least one remote is switched on.
func (s Settings) AnyEnabled() bool { return s.S3.Enabled || s.Server.Enabled }

// Auto reports whether any switched-on remote syncs automatically, so a
// failed start is worth retrying later.
func (s Settings) Auto() bool {
	return (s.S3.Enabled && !s.S3.Manual) || (s.Server.Enabled && !s.Server.Manual)
}

// Normalized returns s trimmed for saving.
func (s Settings) Normalized() Settings {
	return Settings{S3: s.S3.Normalized(), Server: s.Server.Normalized()}
}

// Validate reports what keeps the switched-on remotes from being used.
func (s Settings) Validate() error {
	if s.S3.Enabled {
		if err := s.S3.Validate(); err != nil {
			return errors.New("S3：" + err.Error())
		}
	}
	if s.Server.Enabled {
		if err := s.Server.Validate(); err != nil {
			return errors.New("自建服务：" + err.Error())
		}
	}
	return nil
}

// WithDefaults returns s with the values an empty setting stands for.
func (s S3Settings) WithDefaults() S3Settings {
	if s.IntervalSeconds <= 0 {
		s.IntervalSeconds = int(DefaultInterval / time.Second)
	}
	if strings.TrimSpace(s.Region) == "" {
		s.Region = "us-east-1"
	}
	return s
}

// Normalized returns s trimmed for saving.
func (s S3Settings) Normalized() S3Settings {
	s = s.WithDefaults()
	s.Endpoint = strings.TrimSpace(s.Endpoint)
	s.Region = strings.TrimSpace(s.Region)
	s.Bucket = strings.TrimSpace(s.Bucket)
	s.AccessKey = strings.TrimSpace(s.AccessKey)
	s.SecretKey = strings.TrimSpace(s.SecretKey)
	s.SessionToken = strings.TrimSpace(s.SessionToken)
	if prefix, err := cleanPrefix(s.Prefix); err == nil {
		s.Prefix = prefix
	}
	s.ShareBucket = strings.TrimSpace(s.ShareBucket)
	if s.ShareBucket == "" {
		s.SharePrefix = ""
	} else if prefix, err := cleanPrefix(s.SharePrefix); err == nil {
		s.SharePrefix = prefix
		if s.SharePrefix == "" {
			s.SharePrefix = defaultSharePrefix
		}
	}
	return s
}

// Interval is how often the vault is checked for changes.
func (s S3Settings) Interval() time.Duration {
	return time.Duration(s.WithDefaults().IntervalSeconds) * time.Second
}

// Validate reports what keeps s from being used.
func (s S3Settings) Validate() error {
	if !s.Enabled {
		return nil
	}
	s = s.WithDefaults()
	if !s.Manual && s.IntervalSeconds < 5 {
		return errors.New("自动检查间隔至少 5 秒")
	}
	if _, err := s3Endpoint(s); err != nil {
		return err
	}
	if err := validateBucketName(s.Bucket); err != nil {
		return err
	}
	if _, err := cleanPrefix(s.Prefix); err != nil {
		return err
	}
	if s.ShareBucket != "" {
		if err := validateBucketName(s.ShareBucket); err != nil {
			return errors.New("分享桶：" + err.Error())
		}
		if _, err := cleanPrefix(s.SharePrefix); err != nil {
			return errors.New("分享前缀：" + err.Error())
		}
	}
	if strings.TrimSpace(s.AccessKey) == "" || strings.TrimSpace(s.SecretKey) == "" {
		return errors.New("请填写 S3 的 Access Key 和 Secret Key")
	}
	return nil
}

// FS builds the S3 store s describes.
func (s S3Settings) FS() (FS, error) {
	return NewS3Store(s)
}

// ShareStore builds the store exported PDFs go to. It speaks to the same
// service as the mirror, with the same credentials, but writes to the
// share bucket and prefix.
func (s S3Settings) ShareStore() (*S3Store, error) {
	s = s.Normalized()
	if s.ShareBucket == "" {
		return nil, errors.New("请先在设置里填写分享桶")
	}
	if err := validateBucketName(s.ShareBucket); err != nil {
		return nil, errors.New("分享桶：" + err.Error())
	}
	prefix, err := cleanPrefix(s.SharePrefix)
	if err != nil {
		return nil, errors.New("分享前缀：" + err.Error())
	}
	shared := s
	shared.Bucket = s.ShareBucket
	shared.Prefix = prefix
	shared.ShareBucket = ""
	shared.SharePrefix = ""
	return NewS3Store(shared)
}

// Target names the remote a manifest belongs to. A manifest made for
// another target is not reused, so changing the destination uploads the
// vault again instead of trusting what the old remote had.
func (s S3Settings) Target() string {
	s = s.Normalized()
	// The resolved endpoint matters: the same custom address with another
	// region is another place, and so is Amazon's own endpoint in another
	// region.
	endpoint := strings.TrimSpace(s.Endpoint)
	if u, err := s3Endpoint(s); err == nil {
		endpoint = u.Scheme + "://" + u.Host + strings.TrimSuffix(u.EscapedPath(), "/")
	}
	if endpoint == "" {
		endpoint = "amazonaws"
	}
	return "s3:" + endpoint + "/" + s.Bucket + "/" + s.Prefix
}

// Describe names the remote for people.
func (s S3Settings) Describe() string {
	s = s.Normalized()
	where := s.Bucket
	if s.Prefix != "" {
		where += "/" + s.Prefix
	}
	if s.Endpoint != "" {
		return "S3 · " + where + " · " + s.Endpoint
	}
	return "S3 · " + where
}

// WithDefaults returns s with the values an empty setting stands for.
func (s ServerSettings) WithDefaults() ServerSettings {
	if s.IntervalSeconds <= 0 {
		s.IntervalSeconds = int(DefaultInterval / time.Second)
	}
	return s
}

// Normalized returns s trimmed for saving.
func (s ServerSettings) Normalized() ServerSettings {
	s = s.WithDefaults()
	s.ServerURL = strings.TrimSpace(s.ServerURL)
	s.ServerToken = strings.TrimSpace(s.ServerToken)
	return s
}

// Interval is how often the vault is checked for changes.
func (s ServerSettings) Interval() time.Duration {
	return time.Duration(s.WithDefaults().IntervalSeconds) * time.Second
}

// Validate reports what keeps s from being used.
func (s ServerSettings) Validate() error {
	if !s.Enabled {
		return nil
	}
	s = s.WithDefaults()
	if !s.Manual && s.IntervalSeconds < 5 {
		return errors.New("自动检查间隔至少 5 秒")
	}
	if _, err := serverEndpoint(s.ServerURL); err != nil {
		return err
	}
	return nil
}

// FS builds the server store s describes.
func (s ServerSettings) FS() (FS, error) {
	return NewServerStore(s)
}

// Target names the remote a manifest belongs to, by the server's address.
func (s ServerSettings) Target() string {
	s = s.Normalized()
	if u, err := serverEndpoint(s.ServerURL); err == nil {
		return "http:" + serverURLKey(u)
	}
	return "http:" + strings.TrimSpace(s.ServerURL)
}

// Describe names the remote for people.
func (s ServerSettings) Describe() string {
	s = s.Normalized()
	if u, err := serverEndpoint(s.ServerURL); err == nil {
		return "自建服务 · " + u.Host + strings.TrimSuffix(u.EscapedPath(), "/")
	}
	return "自建服务"
}

// legacySettings is the settings shape of earlier versions, when the app
// mirrored to one remote chosen by Provider.
type legacySettings struct {
	Enabled         bool     `json:"enabled,omitempty"`
	Provider        Provider `json:"provider,omitempty"`
	IntervalSeconds int      `json:"intervalSeconds,omitempty"`
	Manual          bool     `json:"manual,omitempty"`

	Endpoint     string `json:"endpoint,omitempty"`
	Region       string `json:"region,omitempty"`
	Bucket       string `json:"bucket,omitempty"`
	Prefix       string `json:"prefix,omitempty"`
	AccessKey    string `json:"accessKey,omitempty"`
	SecretKey    string `json:"secretKey,omitempty"`
	SessionToken string `json:"sessionToken,omitempty"`
	PathStyle    bool   `json:"pathStyle,omitempty"`
	ShareBucket  string `json:"shareBucket,omitempty"`
	SharePrefix  string `json:"sharePrefix,omitempty"`

	ServerURL   string `json:"serverUrl,omitempty"`
	ServerToken string `json:"serverToken,omitempty"`
}

// UnmarshalJSON reads the current {s3, server} settings, or the older
// flat shape where one provider was chosen at the top.
func (s *Settings) UnmarshalJSON(data []byte) error {
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(data, &keys); err != nil {
		return err
	}
	if _, ok := keys["provider"]; ok {
		var old legacySettings
		if err := json.Unmarshal(data, &old); err != nil {
			return err
		}
		*s = old.settings()
		return nil
	}
	type plain Settings
	return json.Unmarshal(data, (*plain)(s))
}

// settings turns the single-remote settings into the two independent
// blocks. An unknown provider was an NFS or SMB mount, which is no longer
// offered, so its switch starts off.
func (o legacySettings) settings() Settings {
	if o.Provider == ProviderHTTP {
		return Settings{Server: ServerSettings{
			Enabled:         o.Enabled,
			IntervalSeconds: o.IntervalSeconds,
			Manual:          o.Manual,
			ServerURL:       o.ServerURL,
			ServerToken:     o.ServerToken,
		}}
	}
	return Settings{S3: S3Settings{
		Enabled:         o.Enabled && (o.Provider == "" || o.Provider == ProviderS3),
		IntervalSeconds: o.IntervalSeconds,
		Manual:          o.Manual,
		Endpoint:        o.Endpoint,
		Region:          o.Region,
		Bucket:          o.Bucket,
		Prefix:          o.Prefix,
		AccessKey:       o.AccessKey,
		SecretKey:       o.SecretKey,
		SessionToken:    o.SessionToken,
		PathStyle:       o.PathStyle,
		ShareBucket:     o.ShareBucket,
		SharePrefix:     o.SharePrefix,
	}}
}

// s3Endpoint parses the endpoint, filling in Amazon S3's own when empty.
func s3Endpoint(s S3Settings) (*url.URL, error) {
	raw := strings.TrimSpace(s.Endpoint)
	region := strings.TrimSpace(s.Region)
	if region == "" {
		region = "us-east-1"
	}
	if raw == "" {
		if region == "us-east-1" {
			raw = "https://s3.amazonaws.com"
		} else {
			raw = "https://s3." + region + ".amazonaws.com"
		}
	}
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("S3 服务地址无效：%v", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("S3 服务地址必须以 http:// 或 https:// 开头")
	}
	if u.Host == "" {
		return nil, errors.New("S3 服务地址缺少主机名")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("S3 服务地址不能带查询参数或片段")
	}
	if u.User != nil {
		return nil, errors.New("S3 服务地址不能包含账号密码")
	}
	return u, nil
}

// validateBucketName checks a bucket name as S3 accepts it.
func validateBucketName(bucket string) error {
	if strings.TrimSpace(bucket) == "" {
		return errors.New("请填写 S3 存储桶")
	}
	if strings.ContainsAny(bucket, `/\`) || strings.ContainsAny(bucket, " \t\r\n") {
		return errors.New("S3 存储桶名称不能包含空格或斜杠")
	}
	return nil
}

// cleanPrefix trims a remote prefix and checks that it does not climb
// out of the bucket.
func cleanPrefix(prefix string) (string, error) {
	prefix = strings.Trim(strings.TrimSpace(prefix), "/")
	if prefix == "" {
		return "", nil
	}
	for _, part := range strings.Split(prefix, "/") {
		if part == "" || part == "." || part == ".." {
			return "", errors.New("S3 前缀不能包含空段、. 或 ..")
		}
	}
	return prefix, nil
}
