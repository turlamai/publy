#lang racket/base
(require db net/url web-server/http web-server/http/json
         web-server/servlet-env "config.rkt" "http.rkt" "publish-http.rkt"
         "token-cache.rkt")
(provide call-with-fixture-runtime start-fixture-server)
;; A runnable integration server using exclusively synthetic in-memory data.
;; No production DB path, Commerce socket or real WeChat transport accepted.
(define (call-with-fixture-runtime port proc)
  (define cfg (validate-server-config
                (hasheq 'port port 'apiKey "fixture-admin"
                        'secretKey (make-string 64 #\a)
                        'accounts (list (hasheq 'name "fixture" 'appId "fixture" 'appSecret "fixture")))
                "fixture.json"))
  (define conn (sqlite3-connect #:database 'memory #:mode 'create))
  (dynamic-wind
    void
    (lambda ()
      (query-exec conn "CREATE TABLE immediate_publish_claims(request_key TEXT PRIMARY KEY,owner TEXT NOT NULL,fingerprint TEXT NOT NULL,state TEXT NOT NULL,media_id TEXT,completed_at INTEGER,account TEXT,title TEXT,created_at INTEGER)")
      (query-exec conn "CREATE TABLE users(id TEXT PRIMARY KEY,api_key TEXT,disabled_at INTEGER)")
      (query-exec conn "CREATE TABLE accounts(name TEXT PRIMARY KEY,app_id TEXT,app_secret TEXT,owner_user_id TEXT)")
      (define counter 0)
      (define (transport method url body)
        (cond
          [(regexp-match? #rx"/cgi-bin/token[?]" url) (hasheq 'access_token "fixture-token" 'expires_in 7200)]
          [(regexp-match? #rx"/cgi-bin/material/add_material[?]" url)
           (hasheq 'media_id "fixture-material" 'url "https://mmbiz.qpic.cn/fixture")]
          [(regexp-match? #rx"/cgi-bin/draft/add[?]" url)
           (set! counter (add1 counter))
           (hasheq 'media_id (format "fixture-draft-~a" counter))]
          [else (error 'fixture "unsupported synthetic operation")]))
      (define publish (make-isolated-publish-handler conn cfg transport (make-token-cache transport)))
      (define (handler req)
        (define path (map path/param-path (url-path (request-uri req))))
        (define method (request-method req))
        (cond
          [(or (and (bytes=? method #"POST") (equal? path '("v1" "publish")))
               (and (bytes=? method #"GET") (= (length path) 3)
                    (equal? (car path) "v1") (equal? (cadr path) "publish-result")))
           (publish req)]
          [else (candidate-handler req)]))
      (proc cfg handler))
    (lambda () (disconnect conn))))
(define (start-fixture-server port)
  (call-with-fixture-runtime port
    (lambda (cfg handler)
      (serve/servlet handler
        #:listen-ip (server-config-host cfg)
        #:port (server-config-port cfg)
        #:servlet-path "/" #:servlet-regexp #rx""
        #:launch-browser? #f #:banner? #f))))
(module+ main
  (require racket/cmdline)
  (define port (command-line #:program "publy-fixture-server" #:args (port) (string->number port)))
  (start-fixture-server port))
