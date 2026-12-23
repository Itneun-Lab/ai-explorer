/**
 * Hands the keyboard back to the 대기 screen on display (ClosedScreen). A
 * click on a 대기 tab that is already the active one moves focus to the tab
 * itself and changes nothing the screen watches, so its first key would go
 * nowhere: callers ask here, and the screen that holds the keyboard
 * (keyed) takes focus again.
 */
class StandbyFocus {
  tick = $state(0);

  request(): void {
    this.tick++;
  }
}

export const standbyFocus = new StandbyFocus();
