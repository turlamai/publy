#lang racket/base
(require db json racket/string "draft-identity.rkt")
(provide initialize-candidate-jobs! enqueue-candidate-job! claim-due-job!
         finish-candidate-job! interrupt-running-jobs! cancel-candidate-job! get-candidate-job)
;; New isolated SQLite queue, not a migration of legacy jobs.json.
;; Caller must own the only writer; recovery runs once before workers start.
(define (initialize-candidate-jobs! conn)
  (query-exec conn "CREATE TABLE IF NOT EXISTS candidate_jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, body TEXT NOT NULL, due_at INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','running','done','interrupted','cancelled','failed')), media_id TEXT, updated_at INTEGER NOT NULL)")
  (query-exec conn "CREATE INDEX IF NOT EXISTS candidate_jobs_due ON candidate_jobs(state,due_at,id)"))
(define (valid-id? x) (and (string? x) (regexp-match? #px"^[A-Za-z0-9._:-]{1,128}$" x)))
(define (check-time x) (unless (exact-nonnegative-integer? x) (error 'candidate-jobs "invalid time")))
(define (enqueue-candidate-job! conn id owner body due now)
  (check-time due)
  (check-time now)
  (unless (and (valid-id? id) (string? owner) (not (string=? owner "")) (hash? body)
               (valid-id? (hash-ref body 'idempotencyKey #f)) (> due now))
    (error 'candidate-jobs "invalid job"))
  (define key (hash-ref body 'idempotencyKey))
  (define fingerprint (draft-idempotency-key body))
  (call-with-transaction conn
    (lambda ()
      (query-exec conn "INSERT INTO candidate_jobs(id,owner,request_key,fingerprint,body,due_at,state,updated_at) VALUES (?,?,?,?,?,?,'pending',?) ON CONFLICT DO NOTHING"
                  id owner key fingerprint (jsexpr->string body) due now)
      (cond [(= 1 (query-value conn "SELECT changes()")) 'created]
            [else
             (define row (query-maybe-row conn "SELECT owner,fingerprint,due_at FROM candidate_jobs WHERE request_key = ?" key))
             (if (and row (equal? owner (vector-ref row 0))
                      (equal? fingerprint (vector-ref row 1)) (= due (vector-ref row 2)))
                 'existing 'conflict)]))))
(define (claim-due-job! conn now)
  (check-time now)
  ;; UPDATE RETURNING atomically selects and claims; no read/update race.
  (define row (query-maybe-row conn
    "UPDATE candidate_jobs SET state='running',updated_at=? WHERE id=(SELECT id FROM candidate_jobs WHERE state='pending' AND due_at<=? ORDER BY due_at,id LIMIT 1) AND state='pending' RETURNING id,owner,body,request_key,fingerprint"
    now now))
  (and row (hasheq 'id (vector-ref row 0) 'owner (vector-ref row 1)
                   'body (string->jsexpr (vector-ref row 2))
                   'requestKey (vector-ref row 3) 'fingerprint (vector-ref row 4))))
(define (finish-candidate-job! conn id state media-id now)
  (check-time now)
  (unless (and (valid-id? id) (member state '("done" "interrupted" "failed"))
               (if (equal? state "done") (and (string? media-id) (not (string=? media-id ""))) (not media-id)))
    (error 'candidate-jobs "invalid result"))
  (call-with-transaction conn
    (lambda ()
      (query-exec conn "UPDATE candidate_jobs SET state=?,media_id=?,updated_at=? WHERE id=? AND state='running'"
                  state (or media-id sql-null) now id)
      (= 1 (query-value conn "SELECT changes()")))))
(define (interrupt-running-jobs! conn now)
  (check-time now)
  (call-with-transaction conn
    (lambda ()
      (query-exec conn "UPDATE candidate_jobs SET state='interrupted',updated_at=? WHERE state='running'" now)
      (query-value conn "SELECT changes()"))))
(define (cancel-candidate-job! conn id owner now)
  (check-time now)
  (call-with-transaction conn
    (lambda ()
      (query-exec conn "UPDATE candidate_jobs SET state='cancelled',updated_at=? WHERE id=? AND owner=? AND state='pending'" now id owner)
      (= 1 (query-value conn "SELECT changes()")))))
(define (get-candidate-job conn id owner)
  (define row (query-maybe-row conn "SELECT id,state,due_at,media_id FROM candidate_jobs WHERE id=? AND owner=?" id owner))
  (and row (hasheq 'id (vector-ref row 0) 'status (vector-ref row 1)
                   'dueAt (vector-ref row 2) 'mediaId (if (sql-null? (vector-ref row 3)) 'null (vector-ref row 3)))))
