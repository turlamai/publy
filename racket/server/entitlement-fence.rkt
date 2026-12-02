#lang racket/base
(require db)
(provide lookup-entitlement-fence record-entitlement-fence!)
;; Compatible with the existing Node schema. A fence is not authorization;
;; only an independently verified signed payload may be recorded here.
(define (valid-id? v) (and (string? v) (<= 1 (string-length v) 256)))
(define (valid-revision? v) (and (exact-nonnegative-integer? v) (<= v 9007199254740991)))
(define (valid-hash? v) (and (string? v) (regexp-match? #px"^[a-f0-9]{64}$" v)))
(define (reject) (error 'entitlement-fence "invalid entitlement lineage or revision"))
(define (lookup-entitlement-fence conn subject offer)
  (unless (and (valid-id? subject) (valid-id? offer)) (reject))
  (define row (query-maybe-row conn
    "SELECT entitlement_id,revision,payload_sha256 FROM hosted_entitlement_fences WHERE subject=? AND offer=?" subject offer))
  (and row
       (let ([id (vector-ref row 0)] [rev (vector-ref row 1)] [digest (vector-ref row 2)])
         (unless (and (valid-id? id) (valid-revision? rev) (valid-hash? digest)) (reject))
         (hasheq 'entitlement_id id 'revision rev 'payload_sha256 digest))))
(define (record-entitlement-fence! conn subject offer id revision digest #:enroll? [enroll? #f])
  (unless (and (valid-id? subject) (valid-id? offer) (valid-id? id)
               (valid-revision? revision) (valid-hash? digest) (boolean? enroll?)) (reject))
  (call-with-transaction conn
    (lambda ()
      (define old (lookup-entitlement-fence conn subject offer))
      (cond
        [(not old)
         (unless enroll? (reject))
         (query-exec conn "INSERT INTO hosted_entitlement_fences(subject,offer,entitlement_id,revision,payload_sha256) VALUES(?,?,?,?,?)"
                     subject offer id revision digest)
         'enrolled]
        [else
         (unless (equal? id (hash-ref old 'entitlement_id)) (reject))
         (define previous (hash-ref old 'revision))
         (cond
           [(< revision previous) (reject)]
           [(= revision previous)
            (unless (equal? digest (hash-ref old 'payload_sha256)) (reject))
            'unchanged]
           [else
            (query-exec conn "UPDATE hosted_entitlement_fences SET revision=?,payload_sha256=? WHERE subject=? AND offer=?"
                        revision digest subject offer)
            'advanced])]))
    #:option 'immediate))
