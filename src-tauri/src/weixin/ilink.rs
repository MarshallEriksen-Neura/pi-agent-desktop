//! Personal self-bind and text-only subset of Tencent's openclaw-weixin protocol.
//! Never expose request URLs, response bodies, or account credentials to the UI.
use super::View;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, RequestBuilder, Url};
use serde_json::{json, Value};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::{sync::mpsc, time::sleep};

const ORIGIN: &str = "https://ilinkai.weixin.qq.com";
const MAX_BODY: usize = 2 * 1024 * 1024;
type Result<T> = std::result::Result<T, &'static str>;

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn origin(raw: &str) -> Result<String> {
    let url = Url::parse(raw).map_err(|_| "protocol")?;
    if url.scheme() != "https"
        || !url
            .host_str()
            .is_some_and(|host| host.ends_with(".weixin.qq.com"))
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("protocol");
    }
    Ok(url.origin().ascii_serialization())
}

fn nonce() -> Result<u32> {
    let mut bytes = [0; 4];
    rustls::crypto::ring::default_provider()
        .secure_random
        .fill(&mut bytes)
        .map_err(|_| "protocol")?;
    Ok(u32::from_le_bytes(bytes))
}

fn post(client: &Client, url: String) -> Result<RequestBuilder> {
    Ok(client
        .post(url)
        .header("AuthorizationType", "ilink_bot_token")
        .header("X-WECHAT-UIN", STANDARD.encode(nonce()?.to_string())))
}

async fn request(req: RequestBuilder) -> Result<Value> {
    let mut response = req
        .header("iLink-App-Id", "bot")
        .header("iLink-App-ClientVersion", 0x030001u32.to_string())
        .send()
        .await
        .map_err(|e| if e.is_timeout() { "timeout" } else { "network" })?;
    if matches!(response.status().as_u16(), 401 | 403) {
        return Err("auth");
    }
    if !response.status().is_success() {
        return Err("network");
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "network")? {
        if body.len() + chunk.len() > MAX_BODY {
            return Err("protocol");
        }
        body.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&body).map_err(|_| "protocol")?;
    if !value.is_object() {
        return Err("protocol");
    }
    for field in ["ret", "errcode"] {
        match value.get(field).map(Value::as_i64) {
            None | Some(Some(0)) => (),
            Some(Some(-14)) => return Err("limited"),
            _ => return Err("protocol"),
        }
    }
    Ok(value)
}

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("protocol")
}

pub(super) struct Account {
    client: Client,
    pub info: AccountInfo,
    pub token: std::sync::Arc<zeroize::Zeroizing<String>>,
    pub since: u64,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct AccountInfo {
    pub base: String,
    pub owner: String,
    pub bot: String,
}

fn client() -> Result<Client> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(40))
        .build()
        .map_err(|_| "network")
}

pub(super) async fn login(view: &View, mut pins: mpsc::Receiver<String>) -> Result<Account> {
    let client = client()?;
    let qr = request(
        post(
            &client,
            format!("{ORIGIN}/ilink/bot/get_bot_qrcode?bot_type=3"),
        )?
        .timeout(Duration::from_secs(15))
        .json(&json!({"local_token_list":[]})),
    )
    .await?;
    let code = field(&qr, "qrcode")?;
    let content = field(&qr, "qrcode_img_content")?.to_owned();
    if content.len() > 2048 {
        return Err("protocol");
    }
    view.update(|s| {
        s.phase = "qr";
        s.qr = Some(content);
    });
    let mut base = ORIGIN.to_owned();
    let mut pin = None;
    loop {
        let mut req = client
            .get(format!("{base}/ilink/bot/get_qrcode_status"))
            .query(&[("qrcode", code)]);
        if let Some(digits) = &pin {
            req = req.query(&[("verify_code", digits)]);
        }
        let value = match request(req).await {
            Err("timeout") => continue,
            Err("network") => {
                sleep(Duration::from_secs(2)).await;
                continue;
            }
            other => other?,
        };
        match field(&value, "status")? {
            "wait" => (),
            "scaned" | "scaned_but_redirect" => {
                if value["status"] == "scaned_but_redirect" {
                    base = origin(&format!("https://{}", field(&value, "redirect_host")?))?;
                }
                pin = None;
                view.update(|s| {
                    s.phase = "scanned";
                    s.qr = None;
                });
            }
            status if status.contains("need_verifycode") => {
                view.update(|s| {
                    s.phase = "pin";
                    s.qr = None;
                });
                pin = Some(pins.recv().await.ok_or("auth")?);
            }
            "confirmed" => {
                return Ok(Account {
                    client,
                    info: AccountInfo {
                        base: origin(
                            value["baseurl"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .unwrap_or(&base),
                        )?,
                        owner: field(&value, "ilink_user_id")?.into(),
                        bot: field(&value, "ilink_bot_id")?.into(),
                    },
                    token: std::sync::Arc::new(zeroize::Zeroizing::new(
                        field(&value, "bot_token")?.into(),
                    )),
                    since: now_ms(),
                })
            }
            "expired" | "verify_code_blocked" => return Err("expired"),
            "binded_redirect" => return Err("auth"),
            _ => return Err("protocol"),
        }
        sleep(Duration::from_millis(700)).await;
    }
}

impl Account {
    pub fn resume(
        mut info: AccountInfo,
        token: std::sync::Arc<zeroize::Zeroizing<String>>,
    ) -> Result<Self> {
        info.base = origin(&info.base)?;
        Ok(Self {
            client: client()?,
            info,
            token,
            since: now_ms(),
        })
    }

    fn api(&self, path: &str, mut body: Value) -> Result<RequestBuilder> {
        body["base_info"] = json!({
            "channel_version":concat!("3.0.1/pi-desktop-",env!("CARGO_PKG_VERSION")),
            "bot_agent":concat!("PiDesktop/",env!("CARGO_PKG_VERSION"))
        });
        Ok(
            post(&self.client, format!("{}/ilink/bot/{path}", self.info.base))?
                .bearer_auth(self.token.as_str())
                .json(&body),
        )
    }

    pub async fn updates(&self, cursor: &str) -> Result<Value> {
        request(self.api("getupdates", json!({"get_updates_buf":cursor}))?).await
    }

    pub async fn reply(&self, context: &str, text: &str) -> Result<()> {
        let body = json!({"msg":{
            "from_user_id":"","to_user_id":self.info.owner,
            "client_id":format!("pi-{}-{:08x}",now_ms(),nonce()?),
            "message_type":2,"message_state":2,"context_token":context,
            "item_list":[{"type":1,"text_item":{"text":text}}]
        }});
        request(
            self.api("sendmessage", body)?
                .timeout(Duration::from_secs(12)),
        )
        .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    #[ignore = "Requests a real QR code from Tencent without scanning or logging it"]
    async fn live_qr() {
        let view = View(std::sync::Arc::new(std::sync::Mutex::new(
            super::super::Status::idle(),
        )));
        let (_tx, rx) = mpsc::channel(1);
        tokio::select! {
            result=login(&view,rx)=>panic!("unexpected login completion: {:?}", result.err()),
            _=async {
                while view.snapshot().phase!="qr" {sleep(Duration::from_millis(25)).await;}
                assert!(view.snapshot().qr.is_some());
            }=>()
        }
    }

    #[test]
    fn polling_routes_replays_and_control_messages_while_model_lookup_waits() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .max_blocking_threads(1)
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(polling_with_blocked_model_lookup());
    }

    async fn polling_with_blocked_model_lookup() {
        use super::super::{
            router,
            runner::Target,
            store::{Binding, Store},
            Replies, Status,
        };
        use axum::{http::HeaderMap, routing::post, Json, Router};
        use std::sync::{Arc, Mutex};
        // Hold the sole blocking worker until /stop has been processed.
        let (release_model_worker, block) = std::sync::mpsc::channel::<()>();
        let occupied = tokio::task::spawn_blocking(move || {
            let _ = block.recv();
        });
        let (tx, mut rx) = mpsc::channel(8);
        let app=Router::new().route("/ilink/bot/getupdates",post(|headers:HeaderMap,Json(body):Json<Value>| async move {
            assert_eq!(headers["authorization"],"Bearer test");
            assert_eq!(headers["authorizationtype"],"ilink_bot_token");
            let msg=|id,command|json!({"message_id":id,"message_type":1,"create_time_ms":now_ms(),
                "context_token":format!("ctx-{id}"),"from_user_id":"me","to_user_id":"bot",
                "item_list":[{"type":1,"text_item":{"text":command}}]});
            match body["get_updates_buf"].as_str() {
                Some("menu") => Json(json!({"ret":0,"get_updates_buf":"cursor","msgs":[msg(4,"/status"),msg(5,"/stop")]})),
                Some("cursor") => Json(json!({"ret":1})),
                _ => Json(json!({"ret":0,"get_updates_buf":"menu","msgs":[msg(1,"工作区"),msg(2,"2"),msg(2,"2"),msg(3,"模型")]})),
            }
        })).route("/ilink/bot/sendmessage",post(move |Json(body):Json<Value>|async move{
            tx.send(body).await.unwrap();
            Json(json!({"ret":0}))
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let account = Account {
            client: Client::builder().no_proxy().build().unwrap(),
            info: AccountInfo {
                base,
                owner: "me".into(),
                bot: "bot".into(),
            },
            token: std::sync::Arc::new(zeroize::Zeroizing::new("test".into())),
            since: now_ms(),
        };
        let view = View(Arc::new(Mutex::new(Status::idle())));
        let mut ssh = Target::fixture("remote");
        ssh.kind = "ssh".into();
        let replies = Replies {
            ready: "ready".into(),
            stopped: "stop confirmed".into(),
            ..Replies::default()
        };
        let binding = Binding {
            account: account.info.clone(),
            key: String::new(),
            targets: vec!["local".into(), "remote".into()],
            auto_connect: false,
            paused: false,
            replies,
        };
        let store = Store::open(None).unwrap();
        let job = store
            .stage(
                "previous",
                &Target::fixture("local"),
                "previous task",
                now_ms(),
                "queued",
                "old-context",
            )
            .unwrap()
            .unwrap();
        assert!(store.transition(job, "queued", "running", "").unwrap());
        store
            .finish(job, "local", "done", "saved answer", None)
            .unwrap();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            router::listen(
                &view,
                &account,
                vec![Target::fixture("local"), ssh],
                binding,
                store.clone(),
                None,
                Arc::new(Mutex::new(())),
            ),
        )
        .await
        .unwrap();
        drop(release_model_worker);
        occupied.await.unwrap();
        assert_eq!(result, Err("protocol"));
        assert_eq!(store.get("cursor").unwrap(), "cursor");
        server.abort();
        assert_eq!(view.snapshot().active_id.as_deref(), Some("remote"));
        for id in 1..=3 {
            let body = rx.try_recv().unwrap();
            assert_eq!(body["msg"]["to_user_id"], "me");
            assert_eq!(body["msg"]["context_token"], format!("ctx-{id}"));
            let reply = body["msg"]["item_list"][0]["text_item"]["text"]
                .as_str()
                .unwrap();
            match id {
                1 => assert!(reply.contains("2. [SSH] remote")),
                2 => assert_eq!(reply, "[SSH] remote"),
                3 => assert_eq!(reply, "Reading the workspace’s models…"),
                _ => unreachable!(),
            }
        }
        let completion = rx.try_recv().unwrap();
        assert_eq!(completion["msg"]["context_token"], "old-context");
        assert!(completion["msg"]["item_list"][0]["text_item"]["text"]
            .as_str()
            .unwrap()
            .contains("saved answer"));
        assert_eq!(store.pending_notification().unwrap(), None);
        assert_eq!(store.history().unwrap().len(), 1);
        for (id, expected) in [(4, "[SSH] remote\nready"), (5, "stop confirmed")] {
            let body = rx.try_recv().unwrap();
            assert_eq!(body["msg"]["context_token"], format!("ctx-{id}"));
            assert_eq!(body["msg"]["item_list"][0]["text_item"]["text"], expected);
        }
        assert!(rx.try_recv().is_err());
    }
    #[tokio::test]
    async fn offline_gateway_accepts_wechat_request_and_routes_the_same_task() {
        use super::super::{
            router,
            runner::Target,
            store::{Binding, Store},
            Replies, Status,
        };
        use axum::{routing::post, Json, Router};
        use std::sync::{Arc, Mutex};

        let (reply_tx, mut replies) = mpsc::channel(8);
        let app = Router::new()
            .route(
                "/ilink/bot/getupdates",
                post(|Json(body): Json<Value>| async move {
                    let message = |id, line| json!({
                        "message_id": id, "message_type": 1, "create_time_ms": now_ms(),
                        "context_token": format!("ctx-{id}"), "from_user_id": "owner",
                        "to_user_id": "bot", "item_list": [{"type": 1, "text_item": {"text": line}}]
                    });
                    match body["get_updates_buf"].as_str() {
                        Some("offer") => Json(json!({
                            "ret": 0, "get_updates_buf": "selected",
                            "msgs": [message(2, "1"), message(2, "1")]
                        })),
                        Some("selected") => Json(json!({"ret": 1})),
                        _ => Json(json!({
                            "ret": 0, "get_updates_buf": "offer",
                            "msgs": [message(1, "Check the project")]
                        })),
                    }
                }),
            )
            .route(
                "/ilink/bot/sendmessage",
                post(move |Json(body): Json<Value>| async move {
                    reply_tx.send(body).await.unwrap();
                    Json(json!({"ret": 0}))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let account = Account {
            client: Client::builder().no_proxy().build().unwrap(),
            info: AccountInfo {
                base,
                owner: "owner".into(),
                bot: "bot".into(),
            },
            token: Arc::new(zeroize::Zeroizing::new("test".into())),
            since: now_ms(),
        };
        let view = View(Arc::new(Mutex::new(Status::idle())));
        let desktop = Target::fixture("desktop");
        desktop.set_availability(false);
        let mut ssh = Target::fixture("authorized");
        ssh.kind = "ssh".into();
        ssh.set_availability(true);
        let binding = Binding {
            account: account.info.clone(),
            key: String::new(),
            targets: vec![desktop.id.clone(), ssh.id.clone()],
            auto_connect: false,
            paused: false,
            replies: Replies {
                local: "本地".into(),
                started: "开始执行".into(),
                queued: "已加入队列".into(),
                ..Replies::default()
            },
        };
        let store = Store::open(None).unwrap();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            router::listen(
                &view,
                &account,
                vec![desktop, ssh],
                binding,
                store.clone(),
                None,
                Arc::new(Mutex::new(())),
            ),
        )
        .await
        .unwrap();
        server.abort();
        assert_eq!(result, Err("protocol"));
        let records = store.history().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].id, 1);
        assert_eq!(records[0].prompt, "Check the project");
        assert_eq!(records[0].target_id, "authorized");
        assert_eq!(view.snapshot().active_id.as_deref(), Some("authorized"));
        for (index, (context, expected)) in [
            ("ctx-1", "1. [SSH] authorized · 在线"),
            ("ctx-2", "#1 · [SSH] authorized · 已加入队列"),
            ("ctx-2", "#1 · [SSH] authorized · 开始执行"),
        ]
        .iter()
        .enumerate()
        {
            let reply = replies.try_recv().unwrap();
            assert_eq!(reply["msg"]["context_token"], *context, "reply {index}");
            let text = reply["msg"]["item_list"][0]["text_item"]["text"]
                .as_str()
                .unwrap();
            assert!(text.contains(expected), "{text}");
        }
    }

    #[test]
    fn credential_destinations_are_restricted() {
        assert_eq!(
            origin("https://ilinkai.weixin.qq.com/"),
            Ok(ORIGIN.to_string())
        );
        for raw in [
            "http://ilinkai.weixin.qq.com",
            "https://evil.com",
            "https://x.weixin.qq.com:123",
            "https://x.weixin.qq.com@evil.com",
            "https://x.weixin.qq.com.evil.com",
        ] {
            assert!(origin(raw).is_err());
        }
    }
}
