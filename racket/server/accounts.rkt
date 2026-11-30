#lang racket/base
(require db racket/list racket/path "config.rkt")
(provide visible-accounts)

;; Returns #f for invalid credentials, a JSON-compatible name list otherwise.
;; The candidate must point at an isolated snapshot; never create or migrate a DB.
(define (visible-accounts cfg credential)
  (cond
    [(not (and (string? credential) (positive? (string-length credential)))) #f]
    [else
     (define conn (sqlite3-connect #:database (build-path (server-config-data-dir cfg) "users.db")
                                  #:mode 'read-only))
     (dynamic-wind
       void
       (lambda ()
         (call-with-transaction
          conn
          (lambda ()
            (define admin? (string=? credential (server-config-api-key cfg)))
            (define user
              (and (not admin?)
                   (query-maybe-row conn
                     "SELECT id, disabled_at FROM users WHERE api_key = ?" credential)))
            (define config-names
              (map (lambda (a) (hash-ref a 'name)) (server-config-accounts cfg)))
            (cond
              [(and (not admin?)
                    (not (and user (equal? (vector-ref user 1) 0)))) #f]
              [else
               (define names
                 (if admin?
                     (query-list conn "SELECT name FROM accounts")
                     (query-list conn "SELECT name FROM accounts WHERE owner_user_id = ?"
                                 (vector-ref user 0))))
               (define filtered (filter (lambda (n) (not (member n config-names))) names))
               (map (lambda (n) (hasheq 'name n))
                    (if admin? (append config-names filtered) filtered))]))))
       (lambda () (disconnect conn)))]))
