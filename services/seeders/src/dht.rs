use futures_lite::StreamExt;
use mainline::async_dht::AsyncDht;
use mainline::{Dht, Id};
use std::collections::HashSet;
use std::net::SocketAddr;
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

pub struct DhtClient {
    dht: AsyncDht,
}

impl DhtClient {
    pub fn with_bootstrap(port: u16, bootstrap: Option<&[String]>) -> std::io::Result<Self> {
        let mut builder = Dht::builder();
        builder.port(port);
        match bootstrap {
            Some([]) => {
                builder.no_bootstrap();
            }
            Some(nodes) => {
                builder.bootstrap(nodes);
            }
            None => {}
        }
        let dht = builder.build()?.as_async();
        Ok(Self { dht })
    }

    pub async fn warm_up(&self) {
        match tokio::time::timeout(Duration::from_secs(10), self.dht.bootstrapped()).await {
            Ok(true) => tracing::info!("DHT bootstrap complete"),
            Ok(false) => tracing::warn!("DHT bootstrap finished but found no nodes"),
            Err(_) => tracing::warn!("DHT bootstrap did not finish within 10s, continuing anyway"),
        }
    }

    pub async fn get_peers(
        &self,
        info_hash: [u8; 20],
        deadline: Duration,
        found_tx: Option<UnboundedSender<Vec<SocketAddr>>>,
    ) -> Vec<SocketAddr> {
        let id = Id::from(info_hash);
        let mut stream = self.dht.get_peers(id);
        let mut found = HashSet::new();

        let _ = tokio::time::timeout(deadline, async {
            while let Some(batch) = stream.next().await {
                let fresh: Vec<SocketAddr> = batch
                    .into_iter()
                    .map(SocketAddr::V4)
                    .filter(|a| found.insert(*a))
                    .collect();
                if let Some(tx) = &found_tx {
                    if !fresh.is_empty() {
                        let _ = tx.send(fresh);
                    }
                }
            }
        })
        .await;

        found.into_iter().collect()
    }

    pub async fn announce(&self, info_hash: [u8; 20], port: u16, deadline: Duration) -> bool {
        let put = self.dht.announce_peer(Id::from(info_hash), Some(port));
        matches!(tokio::time::timeout(deadline, put).await, Ok(Ok(_)))
    }
}
