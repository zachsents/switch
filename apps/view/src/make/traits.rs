//! What an element's `+behaviors` add to it: `shut` before it's made, `group` as its items are, `behave` once
//! it is.

use super::*;

impl Cx<'_> {
    /// Whether a behavior keeps it from being drawn: its `#id` is false (`+collapse`, `+dismissable`…).
    pub fn shut(&self, _n: &Node, _i: &In) -> bool {
        false
    }

    /// A container's kids as the items of a group (picked, moved, gone through by keys); none when none of its
    /// behaviors is a group's.
    pub fn group(&mut self, _n: &Rc<Node>, _i: &In) -> Option<Vec<View>> {
        None
    }

    /// What its behaviors add to what it drew.
    pub fn behave(&mut self, _n: &Rc<Node>, _i: &In, _t: &Tokens, _v: &mut View) {}
}
