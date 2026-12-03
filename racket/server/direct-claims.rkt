#lang racket/base
(require db "../publy-crypto.rkt" "hosted-quota.rkt" "immediate-claims.rkt")
(provide claim-direct! begin-direct! confirm-direct! mark-direct-unknown!)
;; Isolated transaction seam for trusted, freshly admitted users.
;; Existing Node identity and quota schema; never expose this as HTTP.
;; The outer transaction owns the write lock. Nested Racket DB transactions
;; use savepoints without selecting an additional isolation option.
(define (reject) (error 'direct-claims "invalid or unresolved direct operation"))
(define (request-id start key)
  (sha256 (bytes-append (string->bytes/utf-8 (number->string start)) #"\0" (string->bytes/utf-8 key))))
(define (owner user) (string-append "user:" user))
(define (active? conn user)
  (query-maybe-value conn "SELECT 1 FROM users WHERE id=? AND disabled_at=0" user))
(define (binding conn user key)
  (query-maybe-value conn "SELECT request_id FROM direct_quota_bindings WHERE user_id=? AND operation_key=?" user key))
(define (claim-direct! conn user key fingerprint account title start end now size)
  (unless (and (string? user) (positive? (string-length user))
               (string? key) (regexp-match? #px"^[A-Za-z0-9._:-]{1,128}$" key)
               (string? fingerprint) (regexp-match? #px"^[a-f0-9]{32}$" fingerprint)
               (exact-nonnegative-integer? start) (exact-nonnegative-integer? end)
               (exact-nonnegative-integer? now) (<= start now) (< now end))
    (reject))
  (call-with-transaction conn
    (lambda ()
      (unless (active? conn user) (reject))
      (cond
        [(not (claim-immediate! conn key (owner user) fingerprint account title now))
         (lookup-immediate conn key (owner user) fingerprint)]
        [else
         (define id (request-id start key))
         (define prior (binding conn user key))
         ;; Conservative: a prior operation may still be awaiting recovery.
         (when prior (reject))
         (define reservation
           (reserve-hosted-quota! conn user id (sha256 (string->bytes/utf-8 fingerprint))
                                  start end 30 now #:attachment-bytes size #:max-active-bytes 1000000000))
         (unless (and (equal? (hash-ref reservation 'status) "reserved")
                      (equal? (hash-ref reservation 'state #f) "reserved")) (reject))
         (query-exec conn "INSERT INTO direct_quota_bindings(user_id,operation_key,request_id) VALUES(?,?,?)"
                     user key id)
         (hasheq 'status "claimed")]))
    #:option 'immediate))
(define (checked-binding conn user key fingerprint)
  (unless (query-maybe-value conn "SELECT 1 FROM immediate_publish_claims WHERE request_key=? AND owner=? AND fingerprint=? AND state='pending'" key (owner user) fingerprint)
    (reject))
  (or (binding conn user key) (reject)))
(define (begin-direct! conn user key fingerprint now)
  (call-with-transaction conn
    (lambda ()
      (unless (active? conn user) (reject))
      (begin-hosted-send! conn user (checked-binding conn user key fingerprint) now))
    #:option 'immediate))
(define (confirm-direct! conn user key fingerprint media now)
  (call-with-transaction conn
    (lambda ()
      (define id (checked-binding conn user key fingerprint))
      (confirm-hosted-success! conn user id)
      (confirm-immediate! conn key (owner user) fingerprint media now)
      (lookup-immediate conn key (owner user) fingerprint))
    #:option 'immediate))
(define (mark-direct-unknown! conn user key fingerprint)
  (call-with-transaction conn
    (lambda () (mark-hosted-unknown! conn user (checked-binding conn user key fingerprint)))
    #:option 'immediate))
