//! D-Bus interface used by the KWin script.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::thread;

use pipewire::channel::Sender;
use zbus::message::Header;
use zbus::names::OwnedUniqueName;
use zbus::zvariant::{OwnedValue, Value};
use zbus::{blocking, fdo, interface};

use crate::audio::Msg;
use crate::{i18n, kwinconfig};

pub const BUS_NAME: &str = "io.github.belebob.MuteOnMinimize";
pub const OBJECT_PATH: &str = "/io/github/belebob/MuteOnMinimize";

struct Service {
    tx: Sender<Msg>,
    /// Unique name of the last caller, so its streams can be released when
    /// it disconnects (e.g. KWin exits or crashes).
    client: Arc<Mutex<Option<OwnedUniqueName>>>,
}

#[interface(name = "io.github.belebob.MuteOnMinimize1")]
impl Service {
    /// Replaces the state of the streams: the processes to mute and the
    /// processes to duck, together with their descendants, and the ducking
    /// volume as a percentage of the user's.
    ///
    /// The PID lists take `av` because KWin's `callDBus` marshals a JS array
    /// of numbers as an array of int32 variants.
    fn set_streams(
        &self,
        #[zbus(header)] header: Header<'_>,
        muted: Vec<OwnedValue>,
        ducked: Vec<OwnedValue>,
        duck_percent: i32,
    ) -> fdo::Result<()> {
        let muted = pids_from_values(&muted)?;
        let ducked = pids_from_values(&ducked)?;
        if let Some(sender) = header.sender() {
            *self.client.lock().unwrap() = Some(sender.to_owned().into());
        }
        self.tx
            .send(Msg::SetStreams {
                muted,
                ducked,
                duck: duck_level(duck_percent),
            })
            .map_err(|_| fdo::Error::Failed("audio loop is not running".into()))
    }

    /// Saves the comma-separated list of applications to mute in the
    /// script's settings; KWin scripts cannot write their own config.
    fn set_applications(&self, applications: String) -> fdo::Result<()> {
        if applications.len() > 4096 || applications.contains(['\n', '\r', '\0']) {
            return Err(fdo::Error::InvalidArgs("invalid application list".into()));
        }
        kwinconfig::set_applications(&applications).map_err(fdo::Error::Failed)
    }

    /// Translations of the script's texts for the session language, as a
    /// JSON object mapping English text to translated text.
    fn translations(&self) -> String {
        i18n::translations_json()
    }
}

/// Accepts any integer type, since callers other than KWin may send `au`-like
/// values in a different width. PIDs 0 and 1 are rejected: every process
/// descends from init, so they would mute everything.
fn pid_from_value(value: &Value<'_>) -> Option<u32> {
    let pid = match value {
        Value::I32(n) => u32::try_from(*n).ok()?,
        Value::U32(n) => *n,
        Value::I64(n) => u32::try_from(*n).ok()?,
        Value::U64(n) => u32::try_from(*n).ok()?,
        Value::Value(inner) => return pid_from_value(inner),
        _ => return None,
    };
    (pid > 1).then_some(pid)
}

/// Parses a D-Bus array of PID values; `None` if any of them is not an
/// integer.
fn pids_from_values(values: &[OwnedValue]) -> fdo::Result<HashSet<u32>> {
    values
        .iter()
        .map(|value| pid_from_value(value))
        .collect::<Option<HashSet<u32>>>()
        .ok_or_else(|| fdo::Error::InvalidArgs("expected an array of PIDs".into()))
}

/// The ducking volume as a fraction of the user's volume; 0% would silence
/// the stream, 100% leaves it as it is.
fn duck_level(percent: i32) -> f32 {
    percent.clamp(0, 100) as f32 / 100.0
}

/// Claims the bus name and serves the interface. The returned connection
/// must be kept alive.
pub fn serve(tx: Sender<Msg>) -> zbus::Result<blocking::Connection> {
    let client = Arc::new(Mutex::new(None::<OwnedUniqueName>));
    let connection = blocking::connection::Builder::session()?
        .name(BUS_NAME)?
        .serve_at(
            OBJECT_PATH,
            Service {
                tx: tx.clone(),
                client: client.clone(),
            },
        )?
        .build()?;

    let owner_changes = blocking::fdo::DBusProxy::new(&connection)?.receive_name_owner_changed()?;
    thread::spawn(move || {
        for signal in owner_changes {
            let Ok(args) = signal.args() else {
                continue;
            };
            if args.new_owner().is_some() {
                continue;
            }
            let mut client = client.lock().unwrap();
            if client
                .as_deref()
                .is_some_and(|c| c.as_str() == args.name().as_str())
            {
                *client = None;
                eprintln!("Caller left the bus, unmuting everything");
                let _ = tx.send(Msg::SetStreams {
                    muted: HashSet::new(),
                    ducked: HashSet::new(),
                    duck: 1.0,
                });
            }
        }
    });

    Ok(connection)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pid_values() {
        assert_eq!(pid_from_value(&Value::I32(4242)), Some(4242));
        assert_eq!(pid_from_value(&Value::U64(7)), Some(7));
        assert_eq!(
            pid_from_value(&Value::Value(Box::new(Value::I32(9)))),
            Some(9)
        );
        assert_eq!(pid_from_value(&Value::I32(1)), None);
        assert_eq!(pid_from_value(&Value::I32(-5)), None);
        assert_eq!(pid_from_value(&Value::from("12")), None);
    }

    #[test]
    fn pid_lists() {
        let values = vec![OwnedValue::from(7i32), OwnedValue::from(9u32)];
        assert_eq!(pids_from_values(&values).unwrap(), HashSet::from([7, 9]));
        assert!(pids_from_values(&[OwnedValue::from(1i32)]).is_err());
        assert!(pids_from_values(&[OwnedValue::from(1.5f64)]).is_err());
    }

    #[test]
    fn duck_levels() {
        assert_eq!(duck_level(40), 0.4);
        assert_eq!(duck_level(0), 0.0);
        assert_eq!(duck_level(100), 1.0);
        assert_eq!(duck_level(-5), 0.0);
        assert_eq!(duck_level(150), 1.0);
    }
}
