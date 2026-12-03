#lang racket/base
(require json db net/url racket/port racket/string web-server/http web-server/http/json
         "config.rkt" "publish-request.rkt" "publish-service.rkt" "direct-publish.rkt")
(provide make-isolated-publish-handler)
;; Test-only handler factory. The network server does not import this module.
;; Optional trusted Direct admission is for isolated integration only.
(define (reply code name message)
  (response/jsexpr (hasheq 'code name 'message message) #:code code))
(define (valid-key? key)
  (and (string? key) (regexp-match? #px"^[A-Za-z0-9._:-]{1,128}$" key)))
(define (make-isolated-publish-handler conn cfg transport cache #:admit [admit #f])
  ;; Serialize access to the fixture connection and its transactions.
  (define lock (make-semaphore 1))
  (lambda (req)
    (define path (map path/param-path (url-path (request-uri req))))
    (define method (request-method req))
    (define keys (filter (lambda (h) (string-ci=? (bytes->string/latin-1 (header-field h)) "x-api-key")) (request-headers/raw req)))
    (define api-key
      (and (= (length keys) 1)
           (with-handlers ([exn:fail? (lambda (_) #f)])
             (define raw (header-value (car keys)))
             (and (<= 1 (bytes-length raw) 512) (bytes->string/utf-8 raw)))))
    (define owner
      (and api-key
           (with-handlers ([exn:fail? (lambda (_) #f)])
             (cond [(equal? api-key (server-config-api-key cfg)) "admin"]
                   [admit (call-with-semaphore lock
                            (lambda ()
                              (define user (query-maybe-value conn "SELECT id FROM users WHERE api_key=? AND disabled_at=0" api-key))
                              (and user (string-append "user:" user))))]
                   [else #f]))))
    (cond
      [(not owner)
       (reply 401 "UNAUTHORIZED" "Invalid API key")]
      [(and (bytes=? method #"POST") (equal? path '("v1" "publish")))
       (define raw (request-post-data/raw req))
       (define body
         (and (bytes? raw) (<= (bytes-length raw) (* 45 1024 1024))
              (with-handlers ([exn:fail? (lambda (_) #f)])
                (define in (open-input-string (bytes->string/utf-8 raw)))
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
                 (lambda ()
                   (if (equal? owner "admin")
                       (execute-candidate-publish! conn cfg transport cache api-key body)
                       (execute-direct-publish! conn cfg transport cache api-key body admit)))))
             (case (string->symbol (hash-ref result 'status))
               [(confirmed) (response/jsexpr (hasheq 'mediaId (hash-ref result 'mediaId)
                                                     'requestId (hash-ref result 'requestId)))]
               [(denied) (reply 400 "ACCOUNT_NOT_FOUND" "Unknown account")]
               [(admission-unavailable) (reply 503 "ADMISSION_UNAVAILABLE" "Commercial admission unavailable")]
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
                         "SELECT media_id FROM immediate_publish_claims WHERE request_key = ? AND state = 'confirmed' AND owner = ?" key owner))))
         (response/jsexpr
          (if (and row (string? (vector-ref row 0)) (not (string=? (vector-ref row 0) "")))
              (hasheq 'status "confirmed" 'mediaId (vector-ref row 0) 'requestId key)
              (hasheq 'status "unknown"))))]
      [else (reply 503 "MIGRATION_NOT_READY" "Candidate route unavailable")])))
(define (take-prefix path) (list (car path) (cadr path)))
