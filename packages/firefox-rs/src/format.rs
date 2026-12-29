// Serialize a pruned, ref-annotated forest to compact indented text — the
// string the model actually reads. Format: `[ref] role "name" {state} =value`.
// Pure. Mirrors packages/mini/src/ax-format.ts.
use crate::prune::{is_interactive, is_structural, PrunedNode};

const URGENT: &[&str] = &["alert", "status"];

fn line(node: &PrunedNode, depth: usize) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(ref_) = &node.ref_ {
        parts.push(format!("[{ref_}]"));
    }
    parts.push(node.role.clone());
    if !node.name.trim().is_empty() {
        parts.push(format!("\"{}\"", node.name.trim()));
    }
    if !node.state.is_empty() {
        parts.push(format!("{{{}}}", node.state.join(",")));
    }
    if !node.value.is_empty() {
        parts.push(format!("={}", node.value));
    }
    format!("{}{}", "  ".repeat(depth), parts.join(" "))
}

fn rank(node: &PrunedNode) -> u8 {
    if is_interactive(&node.role) {
        return 0;
    }
    if URGENT.contains(&node.role.as_str()) {
        return 1;
    }
    if is_structural(&node.role) {
        return 2;
    }
    if node.role == "StaticText" || node.role == "text" {
        return 3;
    }
    4
}

fn ordered(nodes: &[PrunedNode]) -> Vec<&PrunedNode> {
    let mut indexed: Vec<(usize, &PrunedNode)> = nodes.iter().enumerate().collect();
    indexed.sort_by_key(|(index, node)| (rank(node), *index));
    indexed.into_iter().map(|(_, node)| node).collect()
}

pub fn format_tree(forest: &[PrunedNode]) -> String {
    let mut out: Vec<String> = Vec::new();
    walk(forest, 0, &mut out);
    out.join("\n")
}

fn walk(nodes: &[PrunedNode], depth: usize, out: &mut Vec<String>) {
    for node in ordered(nodes) {
        out.push(line(node, depth));
        walk(&node.children, depth + 1, out);
    }
}
