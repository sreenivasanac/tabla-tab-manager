use std::collections::HashMap;
use std::sync::Mutex;

/// Counts tries per key in a fixed window that opens with the first try. Used for passcode
/// attempts, keyed by (client address, share token), so one address cannot lock out another.
pub struct RateLimiter {
    max: u32,
    window_ms: i64,
    max_keys: usize,
    max_keys_per_ip: usize,
    state: Mutex<State>,
}

struct State {
    windows: HashMap<(String, String), Window>,
    per_ip: HashMap<String, usize>,
}

struct Window {
    opened_at: i64,
    count: u32,
}

impl RateLimiter {
    pub fn new(max: u32, window_ms: i64, max_keys: usize) -> Self {
        Self { max, window_ms, max_keys, max_keys_per_ip: max_keys, state: Mutex::new(State { windows: HashMap::new(), per_ip: HashMap::new() }) }
    }

    pub fn with_max_keys_per_ip(mut self, max_keys_per_ip: usize) -> Self {
        self.max_keys_per_ip = max_keys_per_ip;
        self
    }

    fn prune_expired(&self, state: &mut State, now_ms: i64) {
        let window_ms = self.window_ms;
        let per_ip = &mut state.per_ip;
        state.windows.retain(|(ip, _), w| {
            if now_ms - w.opened_at < window_ms {
                return true;
            }
            if let Some(count) = per_ip.get_mut(ip) {
                if *count <= 1 {
                    per_ip.remove(ip);
                } else {
                    *count -= 1;
                }
            }
            false
        });
    }

    /// Records one try at `now_ms`. `Err(seconds)` when the key has used its tries (or this IP /
    /// the global table is full of open windows): how long until the window closes.
    pub fn check(&self, key: (String, String), now_ms: i64) -> Result<(), u64> {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !state.windows.contains_key(&key) {
            let ip_count = state.per_ip.get(&key.0).copied().unwrap_or(0);
            if ip_count >= self.max_keys_per_ip || state.windows.len() >= self.max_keys {
                // Bounded memory: closed windows go. An open window is never dropped: it holds a
                // count someone has used up, and dropping it would hand them fresh tries.
                self.prune_expired(&mut state, now_ms);
                let ip_count = state.per_ip.get(&key.0).copied().unwrap_or(0);
                if ip_count >= self.max_keys_per_ip {
                    let oldest = state.windows.iter().filter(|((ip, _), _)| ip == &key.0).map(|(_, w)| w.opened_at).min().unwrap_or(now_ms);
                    let left_ms = (oldest + self.window_ms - now_ms).max(1);
                    return Err(((left_ms + 999) / 1000) as u64);
                }
                if state.windows.len() >= self.max_keys {
                    let oldest = state.windows.values().map(|w| w.opened_at).min().unwrap_or(now_ms);
                    let left_ms = (oldest + self.window_ms - now_ms).max(1);
                    return Err(((left_ms + 999) / 1000) as u64);
                }
            }
            *state.per_ip.entry(key.0.clone()).or_insert(0) += 1;
            state.windows.insert(key, Window { opened_at: now_ms, count: 1 });
            return Ok(());
        }
        let window = state.windows.get_mut(&key).unwrap();
        if now_ms - window.opened_at >= self.window_ms {
            *window = Window { opened_at: now_ms, count: 0 };
        }
        if window.count >= self.max {
            let left_ms = (window.opened_at + self.window_ms - now_ms).max(1);
            return Err(((left_ms + 999) / 1000) as u64);
        }
        window.count += 1;
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).windows.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}
