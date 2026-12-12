#lang racket/base
(require db rackunit racket/file "immediate-claims.rkt")
(module+ test
  (define dir (make-temporary-file "publy-claims~a" 'directory))
  (define path (build-path dir "users.db"))
  (define (with-db proc)
    (define conn (sqlite3-connect #:database path #:mode 'create))
    (dynamic-wind void (lambda () (proc conn)) (lambda () (disconnect conn))))
  (dynamic-wind void
    (lambda ()
      (with-db
       (lambda (db)
         (query-exec db "CREATE TABLE immediate_publish_claims (request_key TEXT PRIMARY KEY, owner TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','confirmed')), media_id TEXT, completed_at INTEGER, account TEXT, title TEXT, created_at INTEGER)")
         (check-true (claim-immediate! db "key" "user:1" "hash" "account" "title" 100))
         (check-false (claim-immediate! db "key" "user:1" "hash" "account" "title" 101))
         (check-false (claim-immediate! db "key" "user:2" "other" "account" "title" 101))
         (check-equal? (lookup-immediate db "key" "user:1" "hash") (hasheq 'status "unknown"))))
      ;; Closing and reopening the database must preserve the pending fence.
      (with-db
       (lambda (db)
         (check-false (claim-immediate! db "key" "user:1" "hash" "account" "title" 999999999))
         (check-exn exn:fail? (lambda () (confirm-immediate! db "key" "user:2" "hash" "media" 200)))
         (check-exn exn:fail? (lambda () (confirm-immediate! db "key" "user:1" "changed" "media" 200)))
         (confirm-immediate! db "key" "user:1" "hash" "media" 200)
         (check-exn exn:fail? (lambda () (confirm-immediate! db "key" "user:1" "hash" "replacement" 201)))))
      (with-db
       (lambda (db)
         (check-equal? (lookup-immediate db "key" "user:1" "hash")
                       (hasheq 'status "confirmed" 'mediaId "media" 'requestId "key"))
         (check-equal? (lookup-immediate db "key" "user:2" "hash") (hasheq 'status "unknown"))
         (check-equal? (lookup-immediate db "key" "user:1" "changed") (hasheq 'status "unknown"))
         (check-false (claim-immediate! db "key" "user:1" "hash" "account" "title" 999999999)))))
    (lambda () (delete-directory/files dir))))
