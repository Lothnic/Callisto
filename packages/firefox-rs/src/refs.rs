// Ref allocation. Refs are stable by page-side DOM identity: the same
// element gets the same `ax-N` for the life of the page, so refs survive clicks
// and state changes without re-allocation. Mirrors packages/mini/src/ax-refs.ts.
use anyhow::{bail, Result};
use std::collections::{HashMap, HashSet};

use crate::prune::{is_interactive, PrunedNode};

#[derive(Debug, Clone)]
pub struct RefInfo {
    pub ref_: String,
    pub node_id: i64,
    pub role: String,
    pub name: String,
}

#[derive(Default)]
pub struct RefRegistry {
    by_node: HashMap<i64, String>,
    by_ref: HashMap<String, RefInfo>,
    current: HashSet<String>,
    next: usize,
}

impl RefRegistry {
    pub fn new() -> Self {
        Self {
            next: 1,
            ..Default::default()
        }
    }

    /// Drop document-local references without reusing their identifiers.
    pub fn reset(&mut self) {
        self.by_node.clear();
        self.by_ref.clear();
        self.current.clear();
    }

    /// Stable ref for a DOM node — allocated once, reused thereafter.
    fn intern(&mut self, node_id: i64, role: &str, name: &str) -> String {
        if !self.by_node.contains_key(&node_id) {
            self.by_node.insert(node_id, format!("ax-{}", self.next));
            self.next += 1;
        }
        let ref_ = self.by_node[&node_id].clone();
        let info = RefInfo {
            ref_: ref_.clone(),
            node_id,
            role: role.to_string(),
            name: name.to_string(),
        };
        self.by_ref.insert(ref_.clone(), info);
        ref_
    }

    /// Walk a pruned forest and stamp `ref` onto every interactive, DOM-backed
    /// node. Mutates in place.
    pub fn annotate(&mut self, forest: &mut [PrunedNode]) {
        self.current.clear();
        for node in forest.iter_mut() {
            self.visit(node);
        }
    }

    fn visit(&mut self, node: &mut PrunedNode) {
        if is_interactive(&node.role) {
            if let Some(node_id) = node.node_id {
                let ref_ = self.intern(node_id, &node.role, &node.name);
                self.current.insert(ref_.clone());
                node.ref_ = Some(ref_);
            }
        }
        for child in node.children.iter_mut() {
            self.visit(child);
        }
    }

    pub fn get(&self, ref_: &str) -> Option<&RefInfo> {
        self.by_ref.get(ref_)
    }

    /// Find a live ref by role and/or accessible name. Errors on ambiguity.
    pub fn find(
        &self,
        role: Option<&str>,
        name: Option<&str>,
        exact: bool,
    ) -> Result<Option<&RefInfo>> {
        let role = role.map(|value| value.to_lowercase());
        let candidates: Vec<&RefInfo> = self
            .by_ref
            .values()
            .filter(|info| self.current.contains(&info.ref_))
            .filter(|info| match &role {
                Some(role) => info.role.to_lowercase() == *role,
                None => true,
            })
            .filter(|info| matches_name(&info.name, name, exact))
            .collect();
        if candidates.len() > 1 {
            bail!(
                "locator matched {} elements; refine the role or name",
                candidates.len()
            );
        }
        Ok(candidates.into_iter().next())
    }
}

fn matches_name(actual: &str, expected: Option<&str>, exact: bool) -> bool {
    let Some(expected) = expected else {
        return true;
    };
    let a = actual.trim();
    let e = expected.trim();
    if exact {
        return a == e;
    }
    if a == e {
        return true;
    }
    a.to_lowercase().contains(&e.to_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refreshed_metadata_is_visible_through_both_indexes() {
        let mut refs = RefRegistry::new();
        let id = refs.intern(1, "button", "Before");
        refs.current.insert(id.clone());
        assert_eq!(refs.intern(1, "button", "After"), id);
        assert!(refs.find(Some("button"), Some("Before"), true).unwrap().is_none());
        assert!(refs.find(Some("button"), Some("After"), true).unwrap().is_some());
    }
}
