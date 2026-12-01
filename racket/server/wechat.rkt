#lang racket/base
(require json net/uri-codec racket/string)
(provide fetch-access-token draft-add draft-page
         exn:fail:wechat? exn:fail:wechat-kind exn:fail:wechat-code)

;; Transport is injected: (method url json-body) -> decoded JSON object.
;; Never include provider payloads, URLs or credentials in exceptions.
(struct exn:fail:wechat exn:fail (kind code))
(define (fail kind [code #f])
  (raise (exn:fail:wechat "WeChat request did not return a verified result"
                         (current-continuation-marks) kind code)))
(define (present? v)
  (and (string? v) (not (string=? (string-trim v) ""))))
(define (request transport method endpoint query body kind)
  (define url (string-append "https://api.weixin.qq.com/cgi-bin/" endpoint "?"
                             (alist->form-urlencoded query)))
  (define result
    (with-handlers ([exn:fail? (lambda (_) (fail kind))])
      (transport method url body)))
  (unless (hash? result) (fail kind))
  (define code (hash-ref result 'errcode 0))
  (unless (exact-integer? code) (fail kind))
  (unless (zero? code) (fail 'provider-rejected code))
  result)
(define (fetch-access-token transport app-id secret)
  (unless (and (present? app-id) (present? secret)) (fail 'invalid-input))
  (define data
    (request transport 'GET "token"
             (list (cons 'grant_type "client_credential") (cons 'appid app-id) (cons 'secret secret))
             #f 'token-unavailable))
  (define token (hash-ref data 'access_token #f))
  (define ttl (hash-ref data 'expires_in 7200))
  (unless (and (present? token) (exact-positive-integer? ttl)) (fail 'token-unavailable))
  (values token ttl))
(define (draft-add transport token article)
  (unless (and (present? token) (hash? article)) (fail 'invalid-input))
  (define data (request transport 'POST "draft/add" (list (cons 'access_token token))
                        (hasheq 'articles (list article)) 'outcome-unknown))
  (define media-id (hash-ref data 'media_id #f))
  (unless (present? media-id) (fail 'outcome-unknown))
  media-id)
(define (draft-page transport token offset count)
  (unless (and (present? token) (exact-nonnegative-integer? offset)
               (exact-positive-integer? count) (<= count 20)) (fail 'invalid-input))
  (define data (request transport 'POST "draft/batchget" (list (cons 'access_token token))
                        (hasheq 'offset offset 'count count 'no_content 1) 'listing-unavailable))
  (define total (hash-ref data 'total_count #f))
  (define items (hash-ref data 'item #f))
  ;; Reject malformed listings rather than implying absence during reconciliation.
  (unless (and (exact-nonnegative-integer? total) (list? items)
               (<= (length items) count) (<= (length items) total))
    (fail 'listing-unavailable))
  (define summaries
    (for/list ([item (in-list items)])
      (unless (hash? item) (fail 'listing-unavailable))
      (define id (hash-ref item 'media_id #f))
      (define content (hash-ref item 'content #f))
      (define news (and (hash? content) (hash-ref content 'news_item #f)))
      (define title (and (pair? news) (hash? (car news)) (hash-ref (car news) 'title #f)))
      (define time (hash-ref item 'update_time #f))
      (unless (and (present? id) (string? title) (exact-nonnegative-integer? time))
        (fail 'listing-unavailable))
      (hasheq 'mediaId id 'title title 'updateTime time)))
  (values total summaries))
