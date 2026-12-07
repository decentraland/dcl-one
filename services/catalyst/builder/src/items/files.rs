//! Where an item's bytes are read: the item-files tree, which every upload
//! goes to, else the content tree, where a deployed item's files arrive with
//! its catalyst deployment. Access is decided before either is read.

use std::collections::HashMap;

use crate::storage::{OpenedContent, StorageError};

use super::ItemsComponent;

impl ItemsComponent {
    /// `hash`'s bytes, opened from the item-files tree, else the content tree.
    pub async fn open_held(&self, hash: &str) -> Result<Option<OpenedContent>, StorageError> {
        match self.blobs.open(hash).await? {
            Some(opened) => Ok(Some(opened)),
            None => self.content.open(hash).await,
        }
    }

    /// Whether either tree holds `hash`.
    pub async fn file_held(&self, hash: &str) -> Result<bool, StorageError> {
        Ok(self.blobs.exist(hash).await? || self.content.exist(hash).await?)
    }

    /// Whether either tree holds each of `hashes`.
    pub async fn files_held(&self, hashes: &[&str]) -> Result<HashMap<String, bool>, StorageError> {
        let mut held = self.blobs.exist_multiple(hashes).await?;
        let absent: Vec<&str> = hashes
            .iter()
            .copied()
            .filter(|hash| !held.get(*hash).copied().unwrap_or(false))
            .collect();
        if !absent.is_empty() {
            held.extend(self.content.exist_multiple(&absent).await?);
        }
        Ok(held)
    }
}
