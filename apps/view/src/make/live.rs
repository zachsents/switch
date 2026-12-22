//! What moves by itself or lives elsewhere: status lines, marks, timers, cameras, models, picks, players, other widgets.

use super::*;

impl Cx<'_> {
    pub fn timer(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn feed(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn model(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn swatch(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn gallery(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn video(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn status(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        self.col(n, i, &Tokens::default())
    }

    pub fn mark(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        self.col(n, i, &Tokens::default())
    }

    pub fn pick(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        self.col(n, i, &Tokens::default())
    }

    pub fn widget(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        self.col(n, i, &Tokens::default())
    }

    pub fn audio(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        self.col(n, i, &Tokens::default())
    }
}
