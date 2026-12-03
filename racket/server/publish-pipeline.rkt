#lang racket/base
(require racket/string racket/list
         "wechat.rkt" "token-cache.rkt" "immediate-claims.rkt")
(provide publish-prepared-draft! deliver-prepared-draft!)
;; Internal candidate only. Caller must authorize the account and bind the
;; request fingerprint to the complete immutable input before invoking this.
;; Prepared article contains already-rendered content; cover processing is
;; intentionally outside this layer. No hosted admission or HTTP route yet.
(define (present? s)
  (and (string? s) (not (string=? (string-trim s) ""))))
(define (publish-prepared-draft! conn transport cache
                                 #:key key #:owner owner #:fingerprint fingerprint
                                 #:account account #:app-id app-id #:secret secret
                                 #:article article #:cover cover #:images [images '()]
                                 #:image-post? [image-post? #f]
                                 #:clock [clock (lambda () (inexact->exact (floor (current-inexact-milliseconds))))])
  (deliver-prepared-draft! transport cache #:account account #:app-id app-id #:secret secret
    #:article article #:cover cover #:images images #:image-post? image-post?
    #:claim (lambda () (if (claim-immediate! conn key owner fingerprint account (hash-ref article 'title) (clock)) #f
                          (lookup-immediate conn key owner fingerprint)))
    #:before-send void
    #:confirm (lambda (media-id) (confirm-immediate! conn key owner fingerprint media-id (clock))
                            (lookup-immediate conn key owner fingerprint))
    #:on-failure void))

;; Shared validated delivery machinery. Callbacks are trusted internal seams.
;; claim returns #f for a newly reserved operation, otherwise a replay result.
(define (deliver-prepared-draft! transport cache
                                 #:account account #:app-id app-id #:secret secret
                                 #:article article #:cover cover #:images [images '()]
                                 #:image-post? [image-post? #f]
                                 #:claim claim #:before-send before-send #:confirm confirm #:on-failure on-failure)
  ;; Validate all local inputs before claiming or causing remote side effects.
  ;; Attachments are triples of safe upload filename, MIME and image bytes.
  (define (attachment? a)
    (and (list? a) (= (length a) 3)
         (string? (car a)) (regexp-match? #px"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" (car a))
         (member (cadr a) '("image/jpeg" "image/png" "image/gif" "image/webp"))
         (bytes? (caddr a)) (<= 1 (bytes-length (caddr a)) (* 10 1024 1024))))
  (unless (and (andmap present? (list account app-id secret))
               (hash? article) (present? (hash-ref article 'title #f))
               (string? (hash-ref article 'content #f))
               (attachment? cover) (list? images) (andmap attachment? images)
               (or (not image-post?) (pair? images)))
    (error 'publish-pipeline "invalid prepared draft"))
  (define names (map car images))
  (unless (= (length names) (length (remove-duplicates names)))
    (error 'publish-pipeline "duplicate attachment name"))
  (define html (hash-ref article 'content))
  (define refs (remove-duplicates
                (map cadr (regexp-match* #px"attachment://([^\"']+)" html #:match-select values))))
  (unless (and (andmap (lambda (ref) (member ref names)) refs)
               (or (not image-post?) (null? refs)))
    (error 'publish-pipeline "unresolved attachment reference"))
  ;; Reserve before any remote work. Even a pre-send failure conservatively
  ;; holds the identity until explicit reconciliation. Never auto-retry.
  (define replay (claim))
  (cond
    [replay replay]
    [else
     (with-handlers ([exn:fail? (lambda (_) (with-handlers ([exn:fail? void]) (on-failure))
                                              (hasheq 'status "unknown"))])
       (define token (token-cache-get! cache app-id secret))
       (define (upload a) (upload-image-material transport token (car a) (cadr a) (caddr a)))
       (define-values (cover-id cover-url) (upload cover))
       (define prepared
         (cond
           [image-post?
            (define image-list
              (for/list ([a (in-list images)])
                (define-values (id url) (upload a))
                (hasheq 'image_media_id id)))
            (hash-set* article 'thumb_media_id cover-id 'article_type "newspic"
                       'image_info (hasheq 'image_list image-list))]
           [else
            (define urls
              (for/hash ([name (in-list refs)])
                (define a (assoc name images))
                (define-values (id url) (upload a))
                (values name url)))
            ;; Replace complete matches, not prefixes of other filenames.
            (define content
              (regexp-replace* #px"attachment://([^\"']+)" html
                               (lambda (whole name) (hash-ref urls name))))
            (hash-set* article 'thumb_media_id cover-id 'content content)]))
       (before-send)
       (define media-id (draft-add transport token prepared))
       (confirm media-id))]))
