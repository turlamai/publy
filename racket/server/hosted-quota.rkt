#lang racket/base
(require db)
(provide reserve-hosted-quota! begin-hosted-send! mark-hosted-unknown!
         confirm-hosted-success! cancel-hosted-before-send! hosted-quota-usage)
;; Existing Node ledger schema. Only callers with freshly verified Commerce
;; admission may reserve. No public route or entitlement decision here.
(define (valid-id? s) (and (string? s) (<= 1 (string-length s) 256)))
(define (nat? n) (and (exact-nonnegative-integer? n) (<= n 9007199254740991)))
(define (reject) (error 'hosted-quota "invalid quota request or transition"))
;; The isolated writer owns this connection. Nested operations use a
;; savepoint; only the outermost transaction requests the SQLite write lock.
(define (with-quota-transaction conn proc)
  (if (in-transaction? conn)
      (call-with-transaction conn proc)
      (call-with-transaction conn proc #:option 'immediate)))
(define (reserve-hosted-quota! conn subject request fingerprint start end allowance now
                               #:attachment-bytes [size 0] #:max-active-bytes [max-size #f])
  (unless (and (valid-id? subject) (valid-id? request)
               (string? fingerprint) (regexp-match? #px"^[a-f0-9]{64}$" fingerprint)
               (andmap nat? (list start end allowance now size))
               (<= start now) (< now end)
               (or (not max-size) (nat? max-size))) (reject))
  (with-quota-transaction conn
    (lambda ()
      (define old (query-maybe-row conn
        "SELECT fingerprint,period_start,period_end,state,attachment_bytes FROM hosted_quota_reservations WHERE subject=? AND request_id=?" subject request))
      (when (and old (not (and (equal? fingerprint (vector-ref old 0))
                              (= start (vector-ref old 1)) (= end (vector-ref old 2))
                              (= size (vector-ref old 4))))) (reject))
      (cond
        [(and old (not (equal? (vector-ref old 3) "cancelled")))
         (hasheq 'status "existing" 'state (vector-ref old 3))]
        [else
         (define period (query-maybe-row conn
           "SELECT period_end,allowance FROM hosted_quota_periods WHERE subject=? AND period_start=?" subject start))
         (cond
           [period (unless (and (= end (vector-ref period 0)) (= allowance (vector-ref period 1))) (reject))]
           [else
            (when (query-maybe-value conn
              "SELECT 1 FROM hosted_quota_periods WHERE subject=? AND period_start<? AND period_end>? LIMIT 1" subject end start) (reject))
            (query-exec conn "INSERT INTO hosted_quota_periods(subject,period_start,period_end,allowance) VALUES(?,?,?,?)"
                        subject start end allowance)])
         (define used (query-value conn
           "SELECT COUNT(*) FROM hosted_quota_reservations WHERE subject=? AND period_start=? AND state IN ('reserved','sending','unknown','succeeded')" subject start))
         (cond
           [(>= used allowance) (hasheq 'status "exhausted")]
           [else
            (when (and max-size
                       (> (+ size (query-value conn
                         "SELECT COALESCE(SUM(attachment_bytes),0) FROM hosted_quota_reservations WHERE subject=? AND state IN ('reserved','sending','unknown')" subject)) max-size))
              (reject))
            (if old
                (query-exec conn "UPDATE hosted_quota_reservations SET state='reserved' WHERE subject=? AND request_id=?" subject request)
                (query-exec conn "INSERT INTO hosted_quota_reservations(subject,request_id,fingerprint,period_start,period_end,state,attachment_bytes) VALUES(?,?,?,?,?,'reserved',?)"
                            subject request fingerprint start end size))
            (hasheq 'status "reserved" 'state "reserved")])]))))
(define (transition! conn subject request target allowed)
  (with-quota-transaction conn
    (lambda ()
      (define state (query-maybe-value conn "SELECT state FROM hosted_quota_reservations WHERE subject=? AND request_id=?" subject request))
      (unless (member state allowed) (reject))
      (unless (equal? state target)
        (query-exec conn "UPDATE hosted_quota_reservations SET state=? WHERE subject=? AND request_id=?" target subject request))
      target)))
(define (begin-hosted-send! conn subject request now)
  (unless (nat? now) (reject))
  (with-quota-transaction conn
    (lambda ()
      (query-exec conn "UPDATE hosted_quota_reservations SET state='sending' WHERE subject=? AND request_id=? AND state='reserved' AND period_start<=? AND period_end>?" subject request now now)
      (unless (= 1 (query-value conn "SELECT changes()")) (reject))
      "sending")))
(define (mark-hosted-unknown! conn subject request)
  (transition! conn subject request "unknown" '("sending" "unknown")))
(define (confirm-hosted-success! conn subject request)
  (transition! conn subject request "succeeded" '("sending" "unknown" "succeeded")))
(define (cancel-hosted-before-send! conn subject request)
  (transition! conn subject request "cancelled" '("reserved" "cancelled")))
(define (hosted-quota-usage conn subject start)
  (define row (query-row conn
    "SELECT COALESCE(SUM(CASE WHEN state='succeeded' THEN 1 ELSE 0 END),0),COALESCE(SUM(CASE WHEN state IN ('reserved','sending','unknown') THEN 1 ELSE 0 END),0) FROM hosted_quota_reservations WHERE subject=? AND period_start=?" subject start))
  (hasheq 'succeeded (vector-ref row 0) 'held (vector-ref row 1)))
