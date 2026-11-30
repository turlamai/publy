#lang racket/base
(require db racket/file rackunit "config.rkt" "accounts.rkt")
(module+ test
  (define dir (make-temporary-file "publy-account-fixture~a" 'directory))
  (dynamic-wind
   void
   (lambda ()
     (define cfg (validate-server-config
                  (hasheq 'apiKey "admin-fixture" 'secretKey (make-string 64 #\a)
                          'dataDir (path->string dir)
                          'accounts (list (hasheq 'name "configured" 'appId "fixture" 'appSecret "fixture")))
                  "server.json"))
     (check-exn exn:fail? (lambda () (visible-accounts cfg "admin-fixture")))
     (check-false (file-exists? (build-path dir "users.db")))
     (define db (sqlite3-connect #:database (build-path dir "users.db") #:mode 'create))
     (dynamic-wind void
       (lambda ()
         (query-exec db "CREATE TABLE users (id TEXT PRIMARY KEY, api_key TEXT UNIQUE, disabled_at INTEGER NOT NULL)")
         (query-exec db "CREATE TABLE accounts (name TEXT PRIMARY KEY, owner_user_id TEXT, app_secret TEXT)")
         (query-exec db "INSERT INTO users VALUES ('u1','key1',0),('u2','key2',0),('u3','disabled',1)")
         (query-exec db "INSERT INTO accounts VALUES ('one','u1','secret'),('two','u2','secret'),('configured','u1','secret')"))
       (lambda () (disconnect db)))
     (define (names key) (map (lambda (a) (hash-ref a 'name)) (visible-accounts cfg key)))
     (check-equal? (names "admin-fixture") '("configured" "one" "two"))
     (check-equal? (visible-accounts cfg "key1") (list (hasheq 'name "one")))
     (check-equal? (names "key2") '("two"))
     (for ([key '(#f "" "wrong" "disabled")]) (check-false (visible-accounts cfg key)))
     (check-equal? (names "key1") '("one")))
   (lambda () (delete-directory/files dir))))
