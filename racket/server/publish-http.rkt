#lang racket/base
(require json db net/url racket/port racket/string web-server/http web-server/http/json
         "config.rkt" "publish-request.rkt" "publish-service.rkt")
(provide make-isolated-publish-handler)
;; Test-only handler factory. The network server does not import this module.
;; Only administrator fixtures can submit; no hosted admission is implied.
(define (reply code name message)
  (response/jsexpr (hasheq 'code name 'message message) #:code code))
(define (valid-key? key)
  (and (string? key) (regexp-match? #px"^[A-Za-z0-9._:-]{1,128}$" key)))
(define (make-isolated-publish-handler conn cfg transport cache)
  ;; Serialize access to the fixture connection and its transactions.
  (define lock (make-semaphore 1))
  (lambda (req)
    (define path (map path/param-path (url-path (request-uri req))))
    (define method (request-method req))
    (define h (headers-assq* #"x-api-key" (request-headers/raw req)))
    (define api-key (and h (bytes->string/utf-8 (header-value h) #\?)))
    (cond
      [(not (equal? api-key (server-config-api-key cfg)))
       (reply 401 "UNAUTHORIZED" "Invalid API key")]
      [(and (bytes=? method #"POST") (equal? path '("v1" "publish")))
       (define raw (request-post-data/raw req))
       (define body
         (and (bytes? raw) (<= (bytes-length raw) (* 45 1024 1024))
              (with-handlers ([exn:fail? (lambda (_) #f)])
                (define in (open-input-bytes raw))
                (define parsed (read-json in))
                (and (hash? parsed) (eof-object? (read-json in))
                     (valid-key? (hash-ref parsed 'idempotencyKey #f))
                     (parse-publish-request parsed)
                     parsed))))
       (if (not body)
           (reply 400 "BAD_REQUEST" "Invalid or unsupported publish request")
           (with-handlers ([exn:fail? (lambda (_) (reply 503 "MIGRATION_NOT_READY" "Candidate unavailable"))])
             (define result
               (call-with-semaphore lock
                 (lambda () (execute-candidate-publish! conn cfg transport cache api-key body))))
             (case (string->symbol (hash-ref result 'status))
               [(confirmed) (response/jsexpr (hasheq 'mediaId (hash-ref result 'mediaId)
                                                     'requestId (hash-ref result 'requestId)))]
               [(denied) (reply 400 "ACCOUNT_NOT_FOUND" "Unknown account")]
               [else (response/jsexpr (hasheq 'code "DRAFT_OUTCOME_UNKNOWN"
                                              'message "Inspect the original draft before resubmission"
                                              'requestId (hash-ref body 'idempotencyKey)) #:code 409)])))]
      [(and (bytes=? method #"GET") (= (length path) 3)
            (equal? (take-prefix path) '("v1" "publish-result"))
            (valid-key? (caddr path)))
       (with-handlers ([exn:fail? (lambda (_) (reply 503 "MIGRATION_NOT_READY" "Candidate unavailable"))])
         (define key (caddr path))
         (define row (call-with-semaphore lock
                       (lambda () (query-maybe-row conn
                         "SELECT media_id FROM immediate_publish_claims WHERE request_key = ? AND state = 'confirmed' AND owner = 'admin'" key))))
         (response/jsexpr
          (if (and row (string? (vector-ref row 0)) (not (string=? (vector-ref row 0) "")))
              (hasheq 'status "confirmed" 'mediaId (vector-ref row 0) 'requestId key)
              (hasheq 'status "unknown"))))]
      [else (reply 503 "MIGRATION_NOT_READY" "Candidate route unavailable")])))
(define (take-prefix path) (list (car path) (cadr path)))
