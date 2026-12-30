use crate::lookup::LookupResult;
use moka::future::Cache;
use moka::Expiry;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub struct PeerCache {
    inner: Cache<[u8; 20], Arc<LookupResult>>,
}

pub fn weight(result: &LookupResult) -> u32 {
    let peers = u32::try_from(result.peers.len()).unwrap_or(u32::MAX);
    256u32.saturating_add(peers.saturating_mul(std::mem::size_of::<std::net::SocketAddr>() as u32))
}

impl PeerCache {
    pub fn new(max_bytes: u64) -> Self {
        let inner = Cache::builder()
            .weigher(|_: &[u8; 20], v: &Arc<LookupResult>| weight(v))
            .max_capacity(max_bytes)
            .expire_after(PerEntryTtl)
            .build();
        Self { inner }
    }

    pub async fn get(&self, key: &[u8; 20]) -> Option<Arc<LookupResult>> {
        self.inner.get(key).await
    }

    pub async fn insert(&self, key: [u8; 20], value: Arc<LookupResult>) {
        self.inner.insert(key, value).await;
    }

    /// Keeps a result `ttl` from now, if it had longer.
    pub async fn shorten(&self, key: [u8; 20], ttl: Duration) {
        if let Some(kept) = self.inner.get(&key).await.filter(|r| r.ttl > ttl) {
            let peers = kept.peers.clone();
            self.insert(key, Arc::new(LookupResult { peers, ttl }))
                .await;
        }
    }
}

struct PerEntryTtl;

impl Expiry<[u8; 20], Arc<LookupResult>> for PerEntryTtl {
    fn expire_after_create(
        &self,
        _key: &[u8; 20],
        value: &Arc<LookupResult>,
        _created_at: Instant,
    ) -> Option<Duration> {
        Some(value.ttl)
    }

    fn expire_after_update(
        &self,
        _key: &[u8; 20],
        value: &Arc<LookupResult>,
        _updated_at: Instant,
        _left: Option<Duration>,
    ) -> Option<Duration> {
        Some(value.ttl)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_result(ttl: Duration) -> Arc<LookupResult> {
        Arc::new(LookupResult { peers: vec![], ttl })
    }

    #[tokio::test]
    async fn an_inserted_result_is_a_hit_within_its_ttl() {
        let cache = PeerCache::new(1 << 20);
        let key = [2u8; 20];
        assert!(cache.get(&key).await.is_none());
        cache
            .insert(key, dummy_result(Duration::from_secs(60)))
            .await;
        assert!(cache.get(&key).await.is_some());
    }

    #[tokio::test]
    async fn short_ttl_entry_expires_quickly() {
        let cache = PeerCache::new(1 << 20);
        let key = [3u8; 20];

        cache
            .insert(key, dummy_result(Duration::from_millis(20)))
            .await;

        tokio::time::sleep(Duration::from_millis(150)).await;
        cache.inner.run_pending_tasks().await;

        assert!(
            cache.get(&key).await.is_none(),
            "entry should have expired by now"
        );
    }

    #[tokio::test]
    async fn a_shortened_entry_expires_sooner_and_never_later() {
        let cache = PeerCache::new(1 << 20);
        let (long, short) = ([4u8; 20], [5u8; 20]);
        cache
            .insert(long, dummy_result(Duration::from_secs(60)))
            .await;
        cache
            .insert(short, dummy_result(Duration::from_millis(20)))
            .await;
        cache.shorten(long, Duration::from_millis(20)).await;
        cache.shorten(short, Duration::from_secs(60)).await;
        assert!(cache.get(&long).await.is_some());
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(cache.get(&long).await.is_none());
        assert!(cache.get(&short).await.is_none());
    }

    #[tokio::test]
    async fn stays_within_its_byte_budget() {
        let budget = 64 * 1024;
        let cache = PeerCache::new(budget);
        let peers: Vec<std::net::SocketAddr> = (0..500u16)
            .map(|i| std::net::SocketAddr::from(([8, 8, (i >> 8) as u8, i as u8], 6881)))
            .collect();
        for k in 0..100u8 {
            let result = Arc::new(LookupResult {
                peers: peers.clone(),
                ..(*dummy_result(Duration::from_secs(60))).clone()
            });
            cache.insert([k; 20], result).await;
        }
        cache.inner.run_pending_tasks().await;
        assert!(cache.inner.weighted_size() <= budget);
        assert!(cache.inner.entry_count() >= 1);
    }
}
