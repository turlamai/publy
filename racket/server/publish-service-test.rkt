#lang racket/base
(require db rackunit racket/string "config.rkt" "credentials.rkt"
         "publish-service.rkt" "token-cache.rkt")
(module+ test
  (define conn (sqlite3-connect #:database 'memory #:mode 'create))
  (dynamic-wind void
    (lambda ()
      (define key (make-string 64 #\a))
      (define cfg (validate-server-config
        (hasheq 'apiKey "admin" 'secretKey key 'accounts
                (list (hasheq 'name "shared" 'appId "app" 'appSecret "secret"))) "server.json"))
      (query-exec conn "CREATE TABLE users (id TEXT PRIMARY KEY, api_key TEXT, disabled_at INTEGER)")
      (query-exec conn "CREATE TABLE accounts (name TEXT PRIMARY KEY, app_id TEXT, app_secret TEXT, owner_user_id TEXT)")
      (query-exec conn "CREATE TABLE immediate_publish_claims (request_key TEXT PRIMARY KEY, owner TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL, media_id TEXT, completed_at INTEGER, account TEXT, title TEXT, created_at INTEGER)")
      (query-exec conn "INSERT INTO users VALUES ('u','user',0)")
      (query-exec conn "INSERT INTO accounts VALUES ('owned','app',?,'u')" (encrypt-credential key "secret"))
      (define calls 0)
      (define (transport method url body)
        (set! calls (add1 calls))
        (cond [(string-contains? url "/token?") (hasheq 'access_token "token" 'expires_in 7200)]
              [(string-contains? url "/material/add_material?") (hasheq 'media_id "cover" 'url "https://mmbiz.qpic.cn/cover")]
              [(string-contains? url "/draft/add?") (hasheq 'media_id "draft")]
              [else (error "unexpected transport")]))
      (define cache (make-token-cache transport))
      (define req (hasheq 'account "shared" 'type "article" 'title "fixture" 'html "<p>fixture</p>"
                         'cover "cover.png" 'images (list (hasheq 'name "cover.png" 'data "YQ==" 'contentType "image/png"))
                         'idempotencyKey "request"))
      (define (run credential request) (execute-candidate-publish! conn cfg transport cache credential request))
      (check-equal? (run "bad" req) (hasheq 'status "denied"))
      (check-equal? (run "user" req) (hasheq 'status "denied"))
      (check-equal? (run "user" (hash-set req 'account "owned")) (hasheq 'status "admission-unavailable"))
      (check-equal? calls 0)
      (check-equal? (query-value conn "SELECT COUNT(*) FROM immediate_publish_claims") 0)
      (check-equal? (run "admin" req) (hasheq 'status "confirmed" 'mediaId "draft" 'requestId "request"))
      (check-equal? calls 3)
      (check-equal? (run "admin" req) (hasheq 'status "confirmed" 'mediaId "draft" 'requestId "request"))
      (check-equal? (run "admin" (hash-set req 'title "changed")) (hasheq 'status "unknown"))
      (check-equal? calls 3))
    (lambda () (disconnect conn))))
