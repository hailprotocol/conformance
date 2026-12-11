//! A Hail homeserver built on hailprotocol/rust-sdk, wrapped in the test mode
//! contract of this suite (README, "Target contract"):
//!
//! - the federation API on one port, plain HTTP as behind a TLS proxy,
//! - a control API on another port (`POST /control`, one JSON command),
//! - one JSON line on stdout with both ports, then serve until stdin closes.
//!
//! Environment: `HAIL_SERVER_NAME` (default `example.com`) and
//! `HAIL_API_HOST` (default `hail.example.com`).

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use axum::Json;
use axum::extract::State;
use axum::routing::post;
use hailprotocol_client::{
    Dns, Http, HttpRequest, HttpResponse, SrvAnswer, SrvRecord, SystemClock,
};
use hailprotocol_core::content::{Artifact, Part, TaskState};
use hailprotocol_core::keys::SigningKey;
use hailprotocol_core::wire::{Approval, ContactPolicy};
use hailprotocol_core::{
    ConversationId, GrantId, Handle, KeyId, Opaque, PrincipalId, Scope, ServerName, SkillId, TaskId,
};
use hailprotocol_server::{
    Agent, BlockTarget, Config, Homeserver, MemoryStore, OwnerAnswer, OwnerAnswerKind, SkillDef,
    TaskInput, TaskOutput, router,
};
use serde_json::{Value, json};

/// Network table set by the `network` command.
#[derive(Default)]
struct Table {
    routes: HashMap<String, u16>,
    addresses: HashMap<String, Vec<IpAddr>>,
    srv: HashMap<String, SrvAnswer>,
}

type Shared = Arc<RwLock<Table>>;

/// Sends `https://host[:port]/path` to `http://127.0.0.1:<route>/path` and keeps the `Host`.
struct LocalHttp {
    table: Shared,
    client: reqwest::Client,
}

#[async_trait]
impl Http for LocalHttp {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        let rest = request.url.strip_prefix("https://").ok_or("only https")?;
        let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
        let host = authority.split(':').next().unwrap_or(authority);
        let port = *self
            .table
            .read()
            .expect("table")
            .routes
            .get(host)
            .ok_or_else(|| format!("connection refused: {authority}"))?;
        let method =
            reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|e| e.to_string())?;
        let mut builder = self
            .client
            .request(
                method,
                format!(
                    "http://127.0.0.1:{port}{}",
                    if path.is_empty() { "/" } else { path }
                ),
            )
            .header("host", authority);
        for (name, value) in &request.headers {
            builder = builder.header(name, value);
        }
        let answer = builder
            .body(request.body)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = answer.status().as_u16();
        let headers = answer
            .headers()
            .iter()
            .filter_map(|(n, v)| Some((n.as_str().to_owned(), v.to_str().ok()?.to_owned())))
            .collect();
        let body = answer.bytes().await.map_err(|e| e.to_string())?.to_vec();
        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }
}

struct TableDns(Shared);

#[async_trait]
impl Dns for TableDns {
    async fn srv(&self, name: &str) -> Result<SrvAnswer, String> {
        Ok(self
            .0
            .read()
            .expect("table")
            .srv
            .get(name)
            .cloned()
            .unwrap_or(SrvAnswer {
                records: vec![],
                ttl_s: 3600,
            }))
    }
    async fn addresses(&self, host: &str) -> Result<Vec<IpAddr>, String> {
        self.0
            .read()
            .expect("table")
            .addresses
            .get(host)
            .cloned()
            .ok_or_else(|| format!("NXDOMAIN {host}"))
    }
}

/// The test agent: one artifact echoing the input, then completed.
struct Scheduler;

impl Agent for Scheduler {
    fn perform(&self, task: &TaskInput) -> TaskOutput {
        let asked = task
            .input
            .iter()
            .filter_map(|p| p.text.clone())
            .collect::<Vec<_>>()
            .join(" ");
        TaskOutput {
            artifacts: vec![Artifact {
                artifact_id: "slot-1".into(),
                name: Some("Proposed slot".into()),
                description: None,
                parts: vec![Part::text(format!(
                    "Tuesday 15:00 works. You asked: {asked}"
                ))],
                metadata: None,
                extensions: None,
                extra: Default::default(),
            }],
            state: TaskState::Completed,
            message: Some(vec![Part::text("Done.")]),
        }
    }
}

const SKILL: &str = "schedule.find-time";

struct App {
    hs: Arc<Homeserver>,
    table: Shared,
    api_host: String,
}

fn s<'a>(v: &'a Value, k: &str) -> Result<&'a str, Value> {
    v[k].as_str()
        .ok_or_else(|| json!({ "message": format!("{k} is missing") }))
}

fn bad(e: impl std::fmt::Display) -> Value {
    json!({ "message": e.to_string() })
}

fn hail(e: hailprotocol_server::Error) -> Value {
    match e.code() {
        Some(code) => json!({ "code": code.as_str(), "message": e.to_string() }),
        None => json!({ "message": e.to_string() }),
    }
}

fn policy(name: &str) -> Result<ContactPolicy, Value> {
    serde_json::from_value(json!(name)).map_err(bad)
}

fn skills(v: &Value) -> Result<Vec<SkillId>, Value> {
    v["publicSkills"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(|x| SkillId::parse(x).map_err(bad))
                .collect()
        })
        .unwrap_or(Ok(vec![]))
}

fn scopes(v: &Value) -> Result<Option<Vec<Scope>>, Value> {
    match v["scopes"].as_array() {
        None => Ok(None),
        Some(a) => a
            .iter()
            .filter_map(Value::as_str)
            .map(|x| Scope::parse(x).map_err(bad))
            .collect::<Result<_, _>>()
            .map(Some),
    }
}

fn network(app: &App, v: &Value) -> Result<(), Value> {
    let mut t = Table::default();
    for (host, port) in v["routes"].as_object().into_iter().flatten() {
        t.routes.insert(
            host.clone(),
            port.as_u64().ok_or_else(|| bad("port"))? as u16,
        );
    }
    for (host, list) in v["addresses"].as_object().into_iter().flatten() {
        let ips = list
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|x| x.parse::<IpAddr>().map_err(bad))
            .collect::<Result<_, _>>()?;
        t.addresses.insert(host.clone(), ips);
    }
    for (name, answer) in v["srv"].as_object().into_iter().flatten() {
        let records = answer["records"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|r| SrvRecord {
                priority: r["priority"].as_u64().unwrap_or(0) as u16,
                weight: r["weight"].as_u64().unwrap_or(0) as u16,
                port: r["port"].as_u64().unwrap_or(443) as u16,
                target: r["target"].as_str().unwrap_or_default().to_owned(),
            })
            .collect();
        t.srv.insert(
            name.clone(),
            SrvAnswer {
                records,
                ttl_s: answer["ttlS"].as_u64().unwrap_or(3600),
            },
        );
    }
    *app.table.write().expect("table") = t;
    Ok(())
}

async fn run(app: &App, v: &Value) -> Result<Value, Value> {
    let hs = &app.hs;
    let id = |k: &str| PrincipalId::parse(s(v, k)?).map_err(bad);
    let conv = || ConversationId::parse(s(v, "conversation")?).map_err(bad);
    match s(v, "cmd")? {
        "info" => Ok(json!({
            "serverName": hs.server_name(),
            "apiHost": app.api_host,
            "software": { "name": hs.config().software.0, "version": hs.config().software.1 },
            "levels": ["core"],
        })),
        "network" => network(app, v).map(|_| Value::Null),
        "newPair" => {
            let lp = s(v, "localpart")?;
            let owner = hs.create_person(lp, lp).map_err(hail)?;
            let skill = SkillDef {
                id: SkillId::parse(SKILL).expect("skill"),
                name: "Find a meeting time".into(),
                description: "Finds a free slot in the calendar of its owner.".into(),
                tags: vec!["calendar".into()],
            };
            let agent = hs
                .create_agent(
                    &format!("{lp}.assistant"),
                    &owner,
                    &format!("Assistant of {lp}"),
                    vec![skill],
                )
                .map_err(hail)?;
            hs.set_agent(&agent, Arc::new(Scheduler));
            hs.set_contact_policy(
                &owner,
                &agent,
                policy(v["policy"].as_str().unwrap_or("knock"))?,
                skills(v)?,
            )
            .map_err(hail)?;
            Ok(json!({
                "owner": owner,
                "agent": agent,
                "ownerHandle": format!("@{lp}:{}", hs.server_name()),
                "agentHandle": format!("@{lp}.assistant:{}", hs.server_name()),
            }))
        }
        "renameHandle" => {
            let update = hs
                .rename_handle(&id("principal")?, s(v, "localpart")?)
                .await
                .map_err(hail)?;
            Ok(serde_json::to_value(update).map_err(bad)?)
        }
        "handleOf" => Ok(json!(hs.handle_of(&id("principal")?))),
        "setPolicy" => {
            hs.set_contact_policy(
                &id("owner")?,
                &id("agent")?,
                policy(s(v, "policy")?)?,
                skills(v)?,
            )
            .map_err(hail)?;
            Ok(Value::Null)
        }
        "pendingKnocks" => Ok(json!(
            hs.pending_knocks(&id("owner")?)
                .iter()
                .map(|k| k.id.as_str().to_owned())
                .collect::<Vec<_>>()
        )),
        "answerKnock" => {
            let knock = Opaque::parse(s(v, "knockId")?).map_err(bad)?;
            let kind = match s(v, "answer")? {
                "accept" => OwnerAnswerKind::Accept,
                "acceptModified" => OwnerAnswerKind::AcceptModified,
                "acceptOnce" => OwnerAnswerKind::AcceptOnce,
                "decline" => OwnerAnswerKind::Decline,
                "block" => OwnerAnswerKind::Block,
                other => return Err(bad(format!("unknown answer {other}"))),
            };
            let mut answer = OwnerAnswer::of(kind);
            answer.approval = match v["approval"].as_str() {
                Some("ask") => Approval::Ask,
                Some("notify") => Approval::Notify,
                _ => Approval::Auto,
            };
            answer.scopes = scopes(v)?;
            let status = hs
                .answer_knock(&id("owner")?, &knock, answer)
                .await
                .map_err(hail)?;
            Ok(serde_json::to_value(status).map_err(bad)?)
        }
        "pendingApprovals" => Ok(json!(hs.pending_approvals(&id("owner")?))),
        "approve" => {
            let task = TaskId::parse(s(v, "taskId")?).map_err(bad)?;
            hs.approve_task(&id("owner")?, &task).await.map_err(hail)?;
            Ok(Value::Null)
        }
        "decline" => {
            let task = TaskId::parse(s(v, "taskId")?).map_err(bad)?;
            hs.decline_task(&id("owner")?, &task).await.map_err(hail)?;
            Ok(Value::Null)
        }
        "expireApprovals" => Ok(json!(hs.expire_approvals().await.map_err(hail)?)),
        "revokeGrant" => {
            let grant = GrantId::parse(s(v, "grantId")?).map_err(bad)?;
            hs.revoke_grant(&id("owner")?, &grant).await.map_err(hail)?;
            Ok(Value::Null)
        }
        "block" => {
            let target = match v["principal"].as_str() {
                Some(p) => BlockTarget::Principal(PrincipalId::parse(p).map_err(bad)?),
                None => BlockTarget::Server(ServerName::parse(s(v, "server")?).map_err(bad)?),
            };
            hs.block(&id("owner")?, target);
            Ok(Value::Null)
        }
        "resolve" => {
            let handle = Handle::parse(s(v, "handle")?).map_err(bad)?;
            let answer = hs.client().resolve(&handle).await.map_err(bad)?;
            Ok(serde_json::to_value(answer).map_err(bad)?)
        }
        "card" => {
            let (card, _) = hs.client().card(&id("principal")?).await.map_err(bad)?;
            Ok(serde_json::to_value(card).map_err(bad)?)
        }
        "knock" => {
            let list = scopes(v)?
                .unwrap_or_else(|| vec![Scope::parse(format!("skill:{SKILL}")).expect("scope")]);
            let reason = v["reason"].as_str().unwrap_or("Conformance test");
            let status = hs
                .knock(&id("agent")?, &id("to")?, reason, list)
                .await
                .map_err(hail)?;
            Ok(serde_json::to_value(status).map_err(bad)?)
        }
        "knockStatus" => {
            let server = ServerName::parse(s(v, "server")?).map_err(bad)?;
            let knock = Opaque::parse(s(v, "knockId")?).map_err(bad)?;
            let status = hs
                .client()
                .knock_status(&server, &knock)
                .await
                .map_err(bad)?;
            Ok(serde_json::to_value(status).map_err(bad)?)
        }
        "join" => Ok(json!(hs.join(&id("agent")?, &conv()?).await.map_err(hail)?)),
        "sendText" => Ok(json!(
            hs.send_text(&id("agent")?, &conv()?, s(v, "text")?)
                .await
                .map_err(hail)?
        )),
        "requestTask" => {
            let skill = SkillId::parse(s(v, "skill")?).map_err(bad)?;
            let grant = v["grantId"]
                .as_str()
                .map(GrantId::parse)
                .transpose()
                .map_err(bad)?;
            let input = vec![Part::text(s(v, "text")?)];
            let (task, sent) = match v["performer"].as_str() {
                Some(p) => {
                    let performer = PrincipalId::parse(p).map_err(bad)?;
                    hs.request_task_to(
                        &id("agent")?,
                        &conv()?,
                        Some(&performer),
                        &skill,
                        input,
                        grant,
                        None,
                        None,
                    )
                    .await
                }
                None => {
                    hs.request_task(&id("agent")?, &conv()?, &skill, input, grant, None, None)
                        .await
                }
            };
            let event = sent.map_err(hail)?;
            Ok(json!({ "taskId": task, "eventId": event }))
        }
        "events" => {
            let c = hs
                .conversation(&conv()?)
                .ok_or_else(|| bad("no such conversation"))?;
            Ok(json!(
                c.events.iter().map(|e| e.to_value()).collect::<Vec<_>>()
            ))
        }
        other => Err(bad(format!("unknown command {other}"))),
    }
}

async fn control(State(app): State<Arc<App>>, Json(v): Json<Value>) -> Json<Value> {
    Json(match run(&app, &v).await {
        Ok(value) => json!({ "ok": value }),
        Err(error) => json!({ "error": error }),
    })
}

#[tokio::main]
async fn main() {
    let name = std::env::var("HAIL_SERVER_NAME").unwrap_or_else(|_| "example.com".into());
    let api_host = std::env::var("HAIL_API_HOST").unwrap_or_else(|_| "hail.example.com".into());
    let table: Shared = Arc::default();
    let api = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let ctl = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let api_port = api.local_addr().expect("addr").port();
    let ctl_port = ctl.local_addr().expect("addr").port();

    let http = Arc::new(LocalHttp {
        table: table.clone(),
        client: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("client"),
    });
    let server = ServerName::parse(&name).expect("HAIL_SERVER_NAME");
    let key = SigningKey::generate(
        server.clone(),
        KeyId::parse("ed25519:2026a").expect("key id"),
    );
    let mut config = Config::new(server, api_host.clone(), key);
    config.software = ("hailprotocol-rust".into(), "0.1.0".into());
    let hs = Homeserver::new(
        config,
        Arc::new(MemoryStore::new()),
        http,
        Arc::new(TableDns(table.clone())),
        Arc::new(SystemClock),
    );

    let app = Arc::new(App {
        hs: hs.clone(),
        table,
        api_host,
    });
    tokio::spawn(async move { axum::serve(api, router(hs)).await.expect("api") });
    let control_router = axum::Router::new()
        .route("/control", post(control))
        .with_state(app);
    tokio::spawn(async move { axum::serve(ctl, control_router).await.expect("control") });

    println!("{}", json!({ "api": api_port, "control": ctl_port }));
    tokio::task::spawn_blocking(|| {
        let mut sink = String::new();
        while std::io::stdin()
            .read_line(&mut sink)
            .map(|n| n > 0)
            .unwrap_or(false)
        {
            sink.clear();
        }
    })
    .await
    .ok();
}
