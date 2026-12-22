//! What opens over the rest, or in place: popovers, menus, dialogs, toasts, accordions, carousels.

use super::*;

impl Cx<'_> {
    pub fn popover(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn hovercard(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn menu(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn toolbar(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn nav(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn panel(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn modal(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn toast(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn accordion(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn collapsible(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn carousel(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn tooltip(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        self.col(n, i, &Tokens::default())
    }

    /// The `#id`s of panels (and `+float` elements) that float at a key whose `toggles:` opens them: drawn there
    /// (`anchored`), not in their own place.
    pub fn floating(&self) -> BTreeSet<String> {
        BTreeSet::new()
    }

    /// A key, with the panel it opens floating by it when there's one.
    pub fn anchored(&mut self, _n: &Rc<Node>, _i: &In, key: View) -> View {
        key
    }
}
