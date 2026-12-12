#lang racket/base
(require db rackunit racket/string "config.rkt" "draft-list.rkt" "token-cache.rkt")
(module+ test
  (define conn (sqlite3-connect #:database 'memory #:mode 'create))
  (dynamic-wind void
    (lambda ()
      (define cfg (validate-server-config
        (hasheq 'apiKey "admin" 'secretKey (make-string 64 #\a)
                'accounts (list (hasheq 'name "shared" 'appId "app" 'appSecret "secret"))) "server.json"))
      (query-exec conn "CREATE TABLE users (id TEXT PRIMARY KEY, api_key TEXT, disabled_at INTEGER)")
      (query-exec conn "CREATE TABLE accounts (name TEXT PRIMARY KEY, app_id TEXT, app_secret TEXT, owner_user_id TEXT)")
      (define calls 0)
      (define mode 'normal)
      (define (transport method url body)
        (set! calls (add1 calls))
        (cond
          [(string-contains? url "/token?") (hasheq 'access_token "fixture" 'expires_in 7200)]
          [else
           (define offset (hash-ref body 'offset))
           (define count (hash-ref body 'count))
           (define total (if (and (eq? mode 'changing) (> offset 0)) 26 25))
           (define n (if (and (eq? mode 'empty) (> offset 0)) 0 (min count (- total offset))))
           (hasheq 'total_count total 'item
                   (for/list ([i (in-range n)])
                     (define id (if (eq? mode 'duplicate) i (+ offset i)))
                     (hasheq 'media_id (number->string id) 'update_time 10
                             'content (hasheq 'news_item (list (hasheq 'title "fixture"))))))]))
      (define cache (make-token-cache transport))
      (define (run [limit 100]) (list-account-drafts conn cfg transport cache "admin" "shared" limit))
      (check-false (list-account-drafts conn cfg transport cache "bad" "shared"))
      (check-equal? calls 0)
      (define full (run))
      (check-true (hash-ref full 'complete))
      (check-equal? (length (hash-ref full 'items)) 25)
      (check-equal? calls 3)
      (check-false (hash-ref (run 10) 'complete))
      (set! mode 'changing)
      (check-false (hash-ref (run) 'complete))
      (set! mode 'duplicate)
      (check-false (hash-ref (run) 'complete))
      (set! mode 'empty)
      (check-false (hash-ref (run) 'complete))
      (check-exn exn:fail? (lambda () (run 201))))
    (lambda () (disconnect conn))))
