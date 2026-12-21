import type { NavigationAction } from '@heycity/shared';

export const routeApps = {
  apple: { name:'Apple Maps', scheme:'maps://', url:(point:string) => 'https://maps.apple.com/?daddr=' + point },
  google: { name:'Google Maps', scheme:'comgooglemaps://', url:(point:string) => 'comgooglemaps://?daddr=' + point },
  waze: { name:'Waze', scheme:'waze://', url:(point:string) => 'waze://?ll=' + point + '&navigate=yes' },
};
export type RouteApp = keyof typeof routeApps;

export function routeUrl(action: NavigationAction, app:RouteApp) {
  const {latitude,longitude} = action.destination;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude)>90 || Math.abs(longitude)>180) return null;
  return routeApps[app].url(latitude + ',' + longitude);
}

export async function openRoute(action: NavigationAction, app:RouteApp, links:{
  canOpenURL:(url:string)=>Promise<boolean>; openURL:(url:string)=>Promise<unknown>;
}, active:()=>boolean):Promise<boolean> {
  const url = routeUrl(action,app);
  if (!url || !active()) return false;
  try {
    if (!await links.canOpenURL(routeApps[app].scheme) || !active()) return false;
    await links.openURL(url);
    return true;
  } catch { return false; }
}
