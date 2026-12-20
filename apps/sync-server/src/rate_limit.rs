use std::collections::HashMap;
use std::sync::Mutex;

/// Counts tries per key in a fixed window that opens with the first try. Used for passcode
/// attempts, keyed by (client address, share token), so one address cannot lock out another.
pub struct RateLimiter {
    max: u32,
    window_ms: i64,
    max_keys: usize,
    windows: Mutex<HashMap<(String, String), Window>>,
}

struct Window {
    opened_at: i64,
    count: u32,
}

impl RateLimiter {
    pub fn new(max: u32, window_ms: i64, max_keys: usize) -> Self {
        Self { max, window_ms, max_keys, windows: Mutex::new(HashMap::new()) }
    }

    /// Records one try at `now_ms`. `Err(seconds)` when the key has used its tries: how long until
    /// the window closes.
    pub fn check(&self, key: (String, String), now_ms: i64) -> Result<(), u64> {
        let mut windows = self.windows.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if windows.len() >= self.max_keys && !windows.contains_key(&key) {
            // Bounded memory: closed windows go first; if every one is still open, the table is
            // full of live limits and the oldest half is dropped.
            windows.retain(|_, w| now_ms - w.opened_at < self.window_ms);
            if windows.len() >= self.max_keys {
                let mut opened: Vec<i64> = windows.values().map(|w| w.opened_at).collect();
                opened.sort_unstable();
                let cutoff = opened[opened.len() / 2];
                windows.retain(|_, w| w.opened_at > cutoff);
            }
        }
        let window = windows.entry(key).or_insert(Window { opened_at: now_ms, count: 0 });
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
        self.windows.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}
