#lang racket/base
(require db racket/string)
(provide claim-immediate! confirm-immediate! lookup-immediate)
;; Candidate uses existing table on an isolated database only.
;; No automatic expiry or release: uncertainty survives restart.
(define (present? s) (and (string? s) (not (string=? (string-trim s) ""))))
(define (validate-identity key owner fingerprint)
  (unless (andmap present? (list key owner fingerprint))
    (error 'immediate-claims "invalid request identity")))
(define (lookup-immediate conn key owner fingerprint)
  (validate-identity key owner fingerprint)
  (define row (query-maybe-row conn
    "SELECT state, media_id FROM immediate_publish_claims WHERE request_key = ? AND owner = ? AND fingerprint = ?"
    key owner fingerprint))
  (cond [(not row) (hasheq 'status "unknown")]
        [(and (equal? (vector-ref row 0) "confirmed") (present? (vector-ref row 1)))
         (hasheq 'status "confirmed" 'mediaId (vector-ref row 1) 'requestId key)]
        [else (hasheq 'status "unknown")]))
(define (claim-immediate! conn key owner fingerprint account title now)
  (validate-identity key owner fingerprint)
  (unless (and (present? account) (string? title) (exact-nonnegative-integer? now))
    (error 'immediate-claims "invalid request context"))
  (call-with-transaction conn
    (lambda ()
      (query-exec conn
        "INSERT INTO immediate_publish_claims(request_key, owner, fingerprint, state, account, title, created_at) VALUES (?, ?, ?, 'pending', ?, ?, ?) ON CONFLICT(request_key) DO NOTHING"
        key owner fingerprint account title now)
      (= (query-value conn "SELECT changes()") 1))))
(define (confirm-immediate! conn key owner fingerprint media-id now)
  (validate-identity key owner fingerprint)
  (unless (and (present? media-id) (exact-nonnegative-integer? now))
    (error 'immediate-claims "invalid confirmed result"))
  (call-with-transaction conn
    (lambda ()
      (query-exec conn
        "UPDATE immediate_publish_claims SET state = 'confirmed', media_id = ?, completed_at = ? WHERE request_key = ? AND owner = ? AND fingerprint = ? AND state = 'pending'"
        media-id now key owner fingerprint)
      (unless (= (query-value conn "SELECT changes()") 1)
        (error 'immediate-claims "IMMEDIATE_CLAIM_CONFLICT")))))
