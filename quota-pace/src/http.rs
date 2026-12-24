use anyhow::{anyhow, Result};
use std::time::Duration;

/// Minimal HTTP request representation for pluggable/offline-testable providers.
#[derive(Debug, Clone)]
pub struct HttpRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub timeout_secs: u64,
}

/// Minimal HTTP response preserving status, multi-valued headers, and UTF-8 body.
#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl HttpResponse {
    /// Return the first matching header value (case-insensitive).
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    /// Return all header values matching `name` (case-insensitive).
    pub fn headers_all(&self, name: &str) -> Vec<&str> {
        self.headers
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
            .collect()
    }
}

/// Trait abstracting HTTPS GET calls so every network provider can be tested offline.
pub trait HttpClient {
    fn get(&self, req: &HttpRequest) -> Result<HttpResponse>;
}

/// Production HTTP client backed by `ureq`.
#[derive(Debug, Default)]
pub struct UreqHttpClient;

impl HttpClient for UreqHttpClient {
    fn get(&self, req: &HttpRequest) -> Result<HttpResponse> {
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(req.timeout_secs.max(1)))
            .build();
        let mut request = agent.get(&req.url);
        for (k, v) in &req.headers {
            request = request.set(k, v);
        }
        match request.call() {
            Ok(resp) => response_from_ureq(resp),
            Err(ureq::Error::Status(_code, resp)) => response_from_ureq(resp),
            Err(ureq::Error::Transport(err)) => Err(anyhow!("http transport error: {err}")),
        }
    }
}

fn response_from_ureq(resp: ureq::Response) -> Result<HttpResponse> {
    let status = resp.status();
    let mut headers = Vec::new();
    for name in resp.headers_names() {
        for value in resp.all(&name) {
            headers.push((name.clone(), value.to_string()));
        }
    }
    let body = resp.into_string()?;
    Ok(HttpResponse {
        status,
        headers,
        body,
    })
}
