//! Charts: rows or series into the house's chart parts.

use super::*;

impl Cx<'_> {
    pub fn plot(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn vega(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }
}
