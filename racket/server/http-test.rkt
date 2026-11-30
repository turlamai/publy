#lang racket/base
(require rackunit json net/url racket/promise racket/port racket/file db
         web-server/http "config.rkt" "http.rkt")

(define (request-for method path [headers '()])
  (request method (string->url path) headers (delay '()) #f
           "127.0.0.1" 8081 "127.0.0.1"))
(define (body-of response)
  (call-with-input-bytes
   (call-with-output-bytes (response-output response)) read-json))
(module+ test
  (define dir (make-temporary-file "publy-http-fixture~a" 'directory))
  (dynamic-wind
    void
    (lambda ()
      (define cfg
        (validate-server-config
         (hasheq 'apiKey "admin-fixture" 'secretKey (make-string 64 #\a)
                 'dataDir (path->string dir)
                 'accounts (list (hasheq 'name "configured" 'appId "fixture" 'appSecret "fixture")))
         "server.json"))
      (define (get path [headers '()])
        (candidate-handler (request-for #"GET" path headers) cfg))
      (define health (get "/health"))
      (check-equal? (response-code health) 200)
      (check-equal? (body-of health) (hasheq 'status "ok" 'service "publy-server" 'protocol "v1"))
      (check-equal? (response-code (get "/ready")) 503)
      (define admin-headers (list (header #"X-API-Key" #"admin-fixture")))
      (check-equal? (response-code (get "/v1/accounts" admin-headers)) 503)
      (check-false (file-exists? (build-path dir "users.db")))
      (define conn (sqlite3-connect #:database (build-path dir "users.db") #:mode 'create))
      (dynamic-wind void
        (lambda ()
          (query-exec conn "CREATE TABLE users (id TEXT PRIMARY KEY, api_key TEXT UNIQUE, disabled_at INTEGER NOT NULL)")
          (query-exec conn "CREATE TABLE accounts (name TEXT PRIMARY KEY, owner_user_id TEXT)")
          (query-exec conn "INSERT INTO users VALUES ('u1','key1',0),('u2','disabled',1)")
          (query-exec conn "INSERT INTO accounts VALUES ('owned','u1'),('private','u2')"))
        (lambda () (disconnect conn)))
      (for ([headers (list '() (list (header #"x-api-key" #"bad"))
                                (list (header #"x-api-key" #"disabled")))])
        (define denied (get "/v1/accounts" headers))
        (check-equal? (response-code denied) 401)
        (check-equal? (body-of denied) (hasheq 'code "UNAUTHORIZED" 'message "Invalid API key")))
      (define owned (get "/v1/accounts" (list (header #"x-api-key" #"key1"))))
      (check-equal? (response-code owned) 200)
      (check-equal? (body-of owned) (hasheq 'accounts (list (hasheq 'name "owned"))))
      (define admin (get "/v1/accounts" admin-headers))
      (check-equal? (response-code admin) 200)
      (check-equal? (body-of admin)
                    (hasheq 'accounts (map (lambda (name) (hasheq 'name name))
                                           '("configured" "owned" "private"))))
      (for ([path '("/v1/publish" "/v1/signup" "/pay/callback" "/v1/accounts")])
        (define blocked (candidate-handler (request-for #"POST" path admin-headers) cfg))
        (check-equal? (response-code blocked) 503)
        (check-equal? (hash-ref (body-of blocked) 'code) "MIGRATION_NOT_READY")))
    (lambda () (delete-directory/files dir))))
