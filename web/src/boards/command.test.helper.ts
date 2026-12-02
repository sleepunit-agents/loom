/** A plain stand-in for shadcn's Command (./ui/command.tsx), for the suites that draw the page with react-test-renderer
 * and test something other than the command menu (the presence, notifications, the address): Radix's dialog draws
 * through a portal, which that renderer cannot follow. The dialog is drawn in place while open, with the menu's
 * content in it; an option is chosen by its click. What the menu itself does is command-menu.test.tsx's, in a real
 * document. Use it as `vi.mock('./ui/command', () => import('./command.test.helper'))`. */
import { createElement, type ReactNode } from 'react';

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const box = (role?: string) => ({ children, heading }: Any) => createElement('div', role ? { role } : null, heading as ReactNode, children as ReactNode);

export const CommandDialog = ({ open, children }: Any) => (open ? createElement('div', { role: 'dialog', 'aria-label': 'Command menu' }, children as ReactNode) : null);
export const Command = box();
export const CommandList = box('listbox');
export const CommandGroup = box('group');
export const CommandEmpty = box();
export const CommandSeparator = () => null;
export const CommandShortcut = box();
export const CommandItem = ({ children, onSelect }: Any) => createElement('div', { role: 'option', onClick: () => onSelect?.() }, children as ReactNode);
export const CommandInput = ({ onValueChange, before: _before, ...props }: Any) =>
  createElement('input', { ...props, role: 'combobox', onChange: (e: { target: { value: string } }) => onValueChange?.(e.target.value) });
