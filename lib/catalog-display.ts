export type CatalogSelection = {model:string;groupId:string;keyId?:string};

function selectionQuery({model,groupId,keyId}:CatalogSelection) {
  return new URLSearchParams(keyId?{model,groupId,keyId}:{model,groupId});
}

export function pricingPath(model:string) {
  return '/pricing?'+new URLSearchParams({model});
}

export function guidePath(selection:CatalogSelection) {
  return '/keys?'+selectionQuery(selection)+'#connection-guide';
}

export function helpPath(selection:CatalogSelection) {
  return '/help?'+selectionQuery(selection);
}

export function catalogPrice(micros:string,multiplierBps:number) {
  // USD per million tokens, with both the micro-dollar and basis-point scales.
  const digits = (BigInt(micros)*BigInt(multiplierBps)).toString().padStart(11,'0');
  const fraction = digits.slice(-10).replace(/0+$/,'').padEnd(2,'0');
  return 'USD '+digits.slice(0,-10)+'.'+fraction;
}
