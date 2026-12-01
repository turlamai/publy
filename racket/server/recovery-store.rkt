#lang racket/base
(require db racket/random openssl/sha1)
(provide resolve-recovery-subject prove-legacy-control apply-recovery!
         recovery-applied? pending-recovery-acks confirm-recovery-ack!)
;; Existing Node schema, isolated database only. No enrollment or public route.
(define (operation? op)
  (and (string? op) (regexp-match? #px"^op_[a-f0-9]{64}$" op)))
(define (resolve-recovery-subject conn user)
  (and (string? user) (<= 1 (string-length user) 256)
       (query-maybe-value conn
         "SELECT b.subject_id FROM hosted_identity_bindings b JOIN users u ON u.id=b.user_id WHERE b.user_id=? AND u.disabled_at=0" user)))
(define (prove-legacy-control conn key)
  (and (string? key) (<= 1 (string-length key) 512)
       (query-maybe-value conn
         "SELECT b.subject_id FROM hosted_identity_bindings b JOIN users u ON u.id=b.user_id WHERE u.api_key=? AND u.disabled_at=0" key)))
(define (recovery-applied? conn user op)
  (and (operation? op)
       (if (query-maybe-value conn "SELECT 1 FROM credential_recovery_operations WHERE operation_id=? AND user_id=?" op user) #t #f)))
(define (apply-recovery! conn user account op now)
  (unless (and (operation? op) (string? account) (exact-nonnegative-integer? now))
    (error 'recovery-store "invalid recovery scope"))
  (call-with-transaction conn
    (lambda ()
      (unless (equal? account (resolve-recovery-subject conn user))
        (error 'recovery-store "account unavailable"))
      (define prior (query-maybe-value conn "SELECT user_id FROM credential_recovery_operations WHERE operation_id=?" op))
      (when (and prior (not (equal? prior user))) (error 'recovery-store "scope conflict"))
      (cond
        [prior (hasheq 'status "already-applied")]
        [else
         (define key (string-append "publy_" (bytes->hex-string (crypto-random-bytes 24))))
         (query-exec conn "UPDATE users SET api_key=? WHERE id=? AND disabled_at=0" key user)
         (unless (= 1 (query-value conn "SELECT changes()")) (error 'recovery-store "account unavailable"))
         (query-exec conn "INSERT INTO credential_recovery_operations(operation_id,user_id,completed_at) VALUES (?,?,?)" op user now)
         (query-exec conn "INSERT INTO credential_recovery_ack_outbox(operation_id,account_id,created_at) VALUES (?,?,?)" op account now)
         (hasheq 'status "applied" 'apiKey key)]))))
(define (pending-recovery-acks conn [limit 100])
  (unless (and (exact-positive-integer? limit) (<= limit 1000))
    (error 'recovery-store "invalid limit"))
  (for/list ([row (in-list (query-rows conn "SELECT operation_id,account_id FROM credential_recovery_ack_outbox ORDER BY created_at,operation_id LIMIT ?" limit))])
    (hasheq 'operationId (vector-ref row 0) 'accountId (vector-ref row 1))))
(define (confirm-recovery-ack! conn op account)
  (query-exec conn "DELETE FROM credential_recovery_ack_outbox WHERE operation_id=? AND account_id=?" op account))
