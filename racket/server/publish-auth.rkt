#lang racket/base
(require db racket/string "config.rkt" "credentials.rkt")
(provide authorize-publish publish-identity? publish-identity-owner
         publish-identity-account publish-identity-app-id publish-identity-secret)
;; Internal resolver; never serialize the returned opaque credential.
(struct publish-identity (owner account app-id secret))
(define (present? s) (and (string? s) (not (string=? (string-trim s) ""))))
(define (authorize-publish conn cfg api-key account)
  (cond
    [(not (and (present? api-key) (present? account))) #f]
    [else
     (call-with-transaction conn
       (lambda ()
         (define admin? (equal? api-key (server-config-api-key cfg)))
         (define user (and (not admin?)
                           (query-maybe-row conn "SELECT id FROM users WHERE api_key = ? AND disabled_at = 0" api-key)))
         (define shared
           (for/first ([a (in-list (server-config-accounts cfg))]
                       #:when (equal? account (hash-ref a 'name))) a))
         (cond
           [shared
            (and admin? (publish-identity "admin" account (hash-ref shared 'appId) (hash-ref shared 'appSecret)))]
           [(or admin? user)
            (define row
              (if admin?
                  (query-maybe-row conn "SELECT name, app_id, app_secret FROM accounts WHERE name = ?" account)
                  (query-maybe-row conn "SELECT name, app_id, app_secret FROM accounts WHERE name = ? AND owner_user_id = ?" account (vector-ref user 0))))
            (and row
                 (publish-identity
                  (if admin? "admin" (string-append "user:" (vector-ref user 0)))
                  (vector-ref row 0) (vector-ref row 1)
                  (decrypt-credential (server-config-secret-key cfg) (vector-ref row 2))))]
           [else #f]))))]))
