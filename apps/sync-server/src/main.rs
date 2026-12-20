use std::net::SocketAddr;
use std::process::ExitCode;

use tabla_sync_server::config::Config;
use tabla_sync_server::{app, db, AppState};

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt().with_ansi(false).init();
    // Fail closed: without a valid token hash nothing is opened and nothing listens.
    let config = match Config::from_env() {
        Ok(config) => config,
        Err(err) => {
            tracing::error!("{err}");
            return ExitCode::from(2);
        }
    };
    let pool = match db::connect(&config.database_url).await {
        Ok(pool) => pool,
        Err(err) => {
            tracing::error!(error = %err, "could not open the database");
            return ExitCode::from(1);
        }
    };
    // Loopback only: nginx is the one way in, which is also why X-Real-IP can be believed.
    let addr = SocketAddr::from(([127, 0, 0, 1], config.port));
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(listener) => listener,
        Err(err) => {
            tracing::error!(error = %err, %addr, "could not listen");
            return ExitCode::from(1);
        }
    };
    tracing::info!(%addr, base = %config.public_base_url, "tabla sync server listening");
    let service = app(AppState::new(pool, &config)).into_make_service_with_connect_info::<SocketAddr>();
    if let Err(err) = axum::serve(listener, service).with_graceful_shutdown(shutdown_signal()).await {
        tracing::error!(error = %err, "server stopped");
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
