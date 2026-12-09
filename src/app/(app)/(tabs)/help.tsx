/**
 * Emergency Help tab.
 *
 * The screen itself lives at `(app)/support.tsx` because it is also linked from
 * the dashboard and from the public route list (it must render without a
 * session). This tab exists so helplines are never more than one persistent tap
 * away, instead of being buried behind another screen.
 */

export { default } from '../support';
