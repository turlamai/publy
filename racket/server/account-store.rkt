#lang racket/base
(require db racket/list racket/string "credentials.rkt")
(provide insert-owned-account! read-owned-account
         account-credential? account-credential-name account-credential-app-id
         account-credential-secret account-credential-owner)

;; Internal storage operations only. The caller owns an isolated test database.
;; No HTTP write route or schema migration is enabled by this module.
(struct account-credential (name app-id secret owner))
(define (present? v)
  (and (string? v) (not (string=? (string-trim v) ""))))

(define (insert-owned-account! conn key owner name app-id secret limit
                               #:reserved-names [reserved '()])
  (unless (and (andmap present? (list owner name app-id secret))
               (exact-nonnegative-integer? limit))
    (error 'account-store "invalid account insertion arguments"))
  (cond
    [(member name reserved) #f]
    [else
     (define encrypted (encrypt-credential key secret))
     ;; One SQL statement checks current user status, count and name uniqueness.
     ;; Never use an upsert here: a conflicting name may belong to another user.
     (call-with-transaction
      conn
      (lambda ()
        (query-exec conn
                    (string-append
                     "INSERT INTO accounts (name, app_id, app_secret, owner_user_id) "
                     "SELECT ?, ?, ?, ? "
                     "WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at = 0) "
                     "AND (SELECT COUNT(*) FROM accounts WHERE owner_user_id = ?) < ? "
                     "ON CONFLICT(name) DO NOTHING")
                    name app-id encrypted owner owner owner limit)
        (= (query-value conn "SELECT changes()") 1)))]))

(define (read-owned-account conn key owner name)
  (unless (and (present? owner) (present? name))
    (error 'account-store "invalid account lookup"))
  (define row
    (query-maybe-row conn
                     (string-append
                      "SELECT a.name, a.app_id, a.app_secret, a.owner_user_id "
                      "FROM accounts a JOIN users u ON u.id = a.owner_user_id "
                      "WHERE a.name = ? AND a.owner_user_id = ? AND u.disabled_at = 0")
                     name owner))
  (and row
       (account-credential (vector-ref row 0) (vector-ref row 1)
                           (decrypt-credential key (vector-ref row 2))
                           (vector-ref row 3))))
