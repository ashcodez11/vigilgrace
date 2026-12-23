/**
 * VigilGrace icon family — 24px grid, 1.75 stroke, round caps/joins.
 * Every icon is a plain outline so weight and size stay consistent.
 */
import { Platform } from 'react-native';
import Svg, { Circle, Path, Rect } from 'react-native-svg';

export type IconName =
  | 'shield'
  | 'shield-alert'
  | 'location'
  | 'contacts'
  | 'lock'
  | 'history'
  | 'sliders'
  | 'check'
  | 'check-circle'
  | 'close'
  | 'warning'
  | 'activity'
  | 'profile'
  | 'chevron-right'
  | 'phone'
  | 'search'
  | 'hospital'
  | 'police'
  | 'pharmacy'
  | 'transit'
  | 'help-circle'
  | 'navigation'
  | 'refresh'
  | 'external-link'
  | 'sun'
  | 'moon'
  | 'eye'
  | 'eye-off';

export interface IconProps {
  name: IconName;
  size?: number;
  color: string;
  strokeWidth?: number;
  /** Omit for decorative icons (hidden from screen readers). */
  label?: string;
}

/**
 * Accessibility props for the SVG root.
 *
 * react-native-svg passes unknown props straight through to the DOM on web,
 * where the React Native accessibility flags (`accessible`,
 * `accessibilityElementsHidden`, `importantForAccessibility`) are invalid
 * attributes and log a console error for every icon. Web gets a plain
 * `role`/`aria-label` pair; native keeps the platform flags.
 */
function accessibilityProps(label?: string) {
  if (Platform.OS === 'web') {
    return label ? { role: 'img' as const, accessibilityLabel: label } : {};
  }
  return {
    accessible: Boolean(label),
    accessibilityLabel: label,
    accessibilityElementsHidden: !label,
    importantForAccessibility: label ? ('yes' as const) : ('no-hide-descendants' as const),
  };
}

export function Icon({ name, size = 24, color, strokeWidth = 1.75, label }: IconProps) {
  const s = { stroke: color, strokeWidth, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, fill: 'none' };
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" {...accessibilityProps(label)}>
      {name === 'shield' && (
        <Path {...s} d="M12 3l7 3v5.5c0 4.7-3 8.2-7 9.5-4-1.3-7-4.8-7-9.5V6l7-3z" />
      )}
      {name === 'shield-alert' && (
        <>
          <Path {...s} d="M12 3l7 3v5.5c0 4.7-3 8.2-7 9.5-4-1.3-7-4.8-7-9.5V6l7-3z" />
          <Path {...s} d="M12 8.5v4" />
          <Circle cx={12} cy={15.6} r={0.9} fill={color} />
        </>
      )}
      {name === 'location' && (
        <>
          <Path {...s} d="M12 21s6-5.6 6-11a6 6 0 10-12 0c0 5.4 6 11 6 11z" />
          <Circle {...s} cx={12} cy={10} r={2.2} />
        </>
      )}
      {name === 'contacts' && (
        <>
          <Circle {...s} cx={9} cy={8} r={3} />
          <Path {...s} d="M3.5 19c0-3 2.5-5 5.5-5s5.5 2 5.5 5" />
          <Circle {...s} cx={17} cy={9} r={2.2} />
          <Path {...s} d="M16.2 14.2c2.6 0 4.3 1.6 4.3 4.3" />
        </>
      )}
      {name === 'lock' && (
        <>
          <Rect {...s} x={5} y={10.5} width={14} height={10} rx={2.5} />
          <Path {...s} d="M8 10.5V8a4 4 0 018 0v2.5" />
          <Circle cx={12} cy={15.5} r={1} fill={color} />
        </>
      )}
      {name === 'history' && (
        <>
          <Circle {...s} cx={12} cy={12} r={9} />
          <Path {...s} d="M12 7v5l3 2" />
        </>
      )}
      {name === 'sliders' && (
        <>
          <Path {...s} d="M4 7h9M19 7h1M4 17h1M11 17h9" />
          <Circle {...s} cx={16} cy={7} r={2.2} />
          <Circle {...s} cx={8} cy={17} r={2.2} />
        </>
      )}
      {name === 'check' && <Path {...s} d="M5 12.5l4.5 4.5L19 7.5" />}
      {name === 'check-circle' && (
        <>
          <Circle {...s} cx={12} cy={12} r={9} />
          <Path {...s} d="M8 12.5l3 3 5-6" />
        </>
      )}
      {name === 'close' && <Path {...s} d="M6 6l12 12M18 6L6 18" />}
      {name === 'warning' && (
        <>
          <Path {...s} d="M12 4l9 16H3L12 4z" />
          <Path {...s} d="M12 10v4" />
          <Circle cx={12} cy={17} r={0.9} fill={color} />
        </>
      )}
      {name === 'activity' && <Path {...s} d="M3 12h4l3-7 4 14 3-7h4" />}
      {name === 'profile' && (
        <>
          <Circle {...s} cx={12} cy={8} r={3.5} />
          <Path {...s} d="M5 20c0-3.6 3-6 7-6s7 2.4 7 6" />
        </>
      )}
      {name === 'chevron-right' && <Path {...s} d="M9 6l6 6-6 6" />}
      {name === 'phone' && (
        <Path
          {...s}
          d="M5 4h4l2 5-2.5 1.5a11 11 0 005 5L15 13l5 2v4a2 2 0 01-2 2A16 16 0 013 6a2 2 0 012-2z"
        />
      )}
      {name === 'search' && (
        <>
          <Circle {...s} cx={11} cy={11} r={7} />
          <Path {...s} d="M20 20l-4-4" />
        </>
      )}
      {name === 'hospital' && (
        <>
          <Rect {...s} x={4} y={4} width={16} height={16} rx={3} />
          <Path {...s} d="M12 8v8M8 12h8" />
        </>
      )}
      {name === 'police' && (
        <>
          <Path {...s} d="M12 3l7 3v5.5c0 4.7-3 8.2-7 9.5-4-1.3-7-4.8-7-9.5V6l7-3z" />
          <Path
            {...s}
            d="M12 8.5l1 2.2 2.4.3-1.8 1.7.5 2.4-2.1-1.2-2.1 1.2.5-2.4-1.8-1.7 2.4-.3z"
          />
        </>
      )}
      {name === 'pharmacy' && (
        <>
          <Circle {...s} cx={12} cy={12} r={9} />
          <Path {...s} d="M12 8v8M8 12h8" />
        </>
      )}
      {name === 'transit' && (
        <>
          <Rect {...s} x={5} y={4} width={14} height={13} rx={2.5} />
          <Path {...s} d="M5 12h14M8 19l-2 2M16 19l2 2" />
          <Circle cx={8.5} cy={14.5} r={0.9} fill={color} />
          <Circle cx={15.5} cy={14.5} r={0.9} fill={color} />
        </>
      )}
      {name === 'help-circle' && (
        <>
          <Circle {...s} cx={12} cy={12} r={9} />
          <Path {...s} d="M9.5 9.5a2.5 2.5 0 014.5 1.5c0 1.5-2 2-2 3" />
          <Circle cx={12} cy={17} r={0.8} fill={color} />
        </>
      )}
      {name === 'navigation' && <Path {...s} d="M12 3l8 17-8-4-8 4 8-17z" />}
      {name === 'refresh' && (
        <>
          <Path {...s} d="M20 12a8 8 0 11-2.4-5.7L20 9" />
          <Path {...s} d="M20 4v5h-5" />
        </>
      )}
      {name === 'external-link' && (
        <>
          <Path {...s} d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6" />
          <Path {...s} d="M15 3h6v6M10 14L20 4" />
        </>
      )}
      {name === 'sun' && (
        <>
          <Circle {...s} cx={12} cy={12} r={4} />
          <Path {...s} d="M12 2v2M12 20v2M4 12H2M22 12h-2M5 5l1.5 1.5M17.5 17.5L19 19M5 19l1.5-1.5M17.5 6.5L19 5" />
        </>
      )}
      {name === 'moon' && <Path {...s} d="M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z" />}
      {name === 'eye' && (
        <>
          <Path {...s} d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z" />
          <Circle {...s} cx={12} cy={12} r={3} />
        </>
      )}
      {name === 'eye-off' && (
        <>
          <Path {...s} d="M2 2l20 20M9.9 9.9a3 3 0 004.2 4.2M3 13s2-4 5.5-5.5M15.5 8.5C19 10 21 12 21 12s-3.6 7-10 7c-2 0-3.8-.7-5.2-1.8" />
        </>
      )}
    </Svg>
  );
}
