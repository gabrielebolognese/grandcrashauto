import { WCFG } from './config';
import type { Weapons } from './Weapons';
import { registerCodex, registerGodItem } from '../../game/registry';

/** X01 Codex entry + god-menu Weapons items (G01 renders them). */
export function registerWeaponCodex(w: Weapons): void {
  registerCodex({
    id: 'X01',
    title: 'Weapons',
    pitch: 'Every vehicle and every body has guns, rockets and bombs: fire, cycle, and the wheel.',
    category: 'Weapons',
    feature: 'weapons',
    controls: {
      pc: 'Left mouse or J = fire (hold = auto) · right mouse or I = alt (aim / lock-on / detonate) · mouse wheel or [ ] = previous / next · hold Z = weapon wheel (point, release; Esc cancels) · hold J + I for 1 s = everything at once · Alt + wheel = camera zoom',
      pad: 'RB = fire · LB = alt · D-pad ↓ tap = next weapon, hold = wheel (right stick picks, release equips) · RB + LB held 1 s = everything at once',
      phone: 'FIRE (hold = auto) · ALT above it (aim / lock / BOOM) · WEAPON chip: tap = next, long-press = wheel (slide, lift to equip)',
    },
    actions: ['weapon.fire', 'weapon.alt', 'weapon.next', 'weapon.prev', 'weapon.wheel'],
    tryIt: 'car; weapon rocket; gas 2; aim nearest car; trigger 3; wait 3; aim off; weapon mg; trigger 2',
  });
  registerGodItem({
    id: 'weapons.bottomless', tab: 'weapons', section: 'Ammo', label: 'Bottomless magazines (no reloads)', icon: '∞', feature: 'weapons', kind: 'toggle',
    get: () => WCFG.bottomless, set: (v) => (WCFG.bottomless = !!v),
  });
  registerGodItem({
    id: 'weapons.all', tab: 'weapons', section: 'Fire', label: 'Everything at once', icon: '💥', feature: 'weapons', kind: 'button',
    onPress: () => {
      w.agentFireT = w.agentAltT = 1.3;
    },
    command: 'trigger both 1.3',
  });
  registerGodItem({
    id: 'weapons.clear', tab: 'weapons', section: 'Fire', label: 'Clear projectiles & charges', icon: '🧹', feature: 'weapons', kind: 'button',
    onPress: () => w.clear(),
  });
  registerGodItem({
    id: 'weapons.next', tab: 'weapons', section: 'Loadout', label: 'Next weapon', icon: '▸', feature: 'weapons', kind: 'button',
    onPress: () => w.select('next'),
    command: 'weapon next',
  });
}
