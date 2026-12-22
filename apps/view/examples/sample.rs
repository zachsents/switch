//! Every part as JSON (`src/sample.rs`): what the iPhone's drawing is checked with.
fn main() {
    println!("{}", serde_json::to_string(&switch_view::sample::all()).unwrap_or_default());
}
