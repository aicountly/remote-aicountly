//! Remote 2.0: what the person at this computer allows, answered here.
//!
//! Every call goes out on this computer's own device credential — the window
//! never holds it, and never holds the person's portal token either. The
//! temporary password is the one secret the window may see, and only on an
//! explicit Reveal or Copy; it is never part of the state the window renders
//! from, and never logged.

use std::sync::Arc;

use remote_core::{AccessState, AccessUpdate, AgentEvent};
use serde::Serialize;

use super::computers::{checked, client, say};
use crate::Agent;

/// The temporary password, for an explicit Reveal or Copy.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevealedPassword {
    /// `K7QX-M2RD-9PZT`.
    pub formatted: String,
    /// When it stops working.
    pub expires_at: String,
}

/// Read this computer's state from the server now rather than at the next
/// poll (up to a minute away).
///
/// The window calls this when a portal page closes and when the Unattended
/// access screen opens: unattended access is switched on in the portal, and
/// the screen used to say OFF until the next poll brought the change. It asks
/// for nothing and changes nothing; the poll reads `GET /devices/me` as always.
#[tauri::command]
pub fn refresh_from_server(agent: tauri::State<'_, Arc<Agent>>) {
    agent.nudge_access();
}

/// The temporary password held here, or `None` when there is none to show.
#[tauri::command]
pub fn reveal_temporary_password(agent: tauri::State<'_, Arc<Agent>>) -> Option<RevealedPassword> {
    agent.temporary_password().map(|held| RevealedPassword {
        formatted: held.formatted,
        expires_at: held.expires_at,
    })
}

/// Replace the temporary password now. The old one stops working at once.
#[tauri::command]
pub async fn regenerate_temporary_password(
    agent: tauri::State<'_, Arc<Agent>>,
) -> Result<RevealedPassword, String> {
    let issued = client(&agent)?
        .rotate_temporary_password()
        .await
        .map_err(say)?;
    let revealed = RevealedPassword {
        formatted: issued.formatted.clone(),
        expires_at: issued.expires_at.clone(),
    };
    agent.hold_temporary_password(Some(issued));
    agent.nudge_access();

    tracing::info!("a new temporary password was issued from the window");

    Ok(revealed)
}

/// Change what this computer allows.
#[tauri::command]
pub async fn update_access(
    agent: tauri::State<'_, Arc<Agent>>,
    update: AccessUpdate,
) -> Result<AccessState, String> {
    let access = client(&agent)?.update_access(&update).await.map_err(say)?;
    if !access.temporary_password.enabled {
        agent.hold_temporary_password(None);
    }
    agent.nudge_access();

    Ok(access)
}

/// "Stop all incoming access": end whatever is running here first, then have
/// the server end every session, switch requests and unattended access off and
/// revoke the temporary password.
#[tauri::command]
pub async fn stop_all_incoming(
    agent: tauri::State<'_, Arc<Agent>>,
) -> Result<remote_core::AgentState, String> {
    // Locally first: capture and input stop on this machine without waiting on
    // the network, exactly as the emergency shortcut does.
    if let Some(session) = agent.state().active_session() {
        let _ = crate::ipc::session_ended(&session.session_uuid);
    }
    let _ = agent.end_session();
    agent.hold_temporary_password(None);

    let (ended, access) = client(&agent)?.stop_all_incoming().await.map_err(say)?;
    tracing::warn!(ended, "all incoming access was stopped from this computer");

    let state = agent.state();
    let updated = agent.apply(AgentEvent::AccessChanged {
        remote_id: state.remote_id.clone(),
        device_name: state.device_name.clone().unwrap_or_default(),
        name_version: state.name_version,
        access: Some(access),
        incoming_requests: Vec::new(),
    });
    agent.nudge_access();

    Ok(updated)
}

/// Accept or decline a request made by this computer's Remote ID.
///
/// Accepting only answers the server; the connection loop then finds the
/// session among those to host and starts it — the screen is captured as soon
/// as the viewer's connection is up, with nothing else to press.
#[tauri::command]
pub async fn answer_request(
    agent: tauri::State<'_, Arc<Agent>>,
    session_uuid: String,
    accept: bool,
    allow_control: bool,
) -> Result<(), String> {
    let session_uuid = checked(&session_uuid)?;
    let client = client(&agent)?;

    if accept {
        client
            .accept_request(session_uuid, allow_control)
            .await
            .map_err(say)?;
    } else {
        client.decline_request(session_uuid).await.map_err(say)?;
    }

    tracing::info!(
        accept,
        allow_control,
        "answered a request for this computer"
    );
    agent.nudge_access();

    Ok(())
}

/// Rename this computer. Refused if it was renamed elsewhere since
/// `expected_version` was read.
#[tauri::command]
pub async fn rename_this_computer(
    agent: tauri::State<'_, Arc<Agent>>,
    name: String,
    expected_version: Option<i64>,
) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 160 {
        return Err("Give this computer a name of up to 160 characters.".into());
    }

    client(&agent)?
        .rename_self(name, expected_version)
        .await
        .map_err(say)?;
    agent.nudge_access();

    Ok(())
}
