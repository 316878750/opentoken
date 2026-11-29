export function ccSwitchImportUrl(endpoint:string,model:string,prefix:string,secret:string) {
  if (!/^mg_[A-Za-z0-9_-]{43}$/.test(secret) || secret.slice(0,12)!==prefix) return null;
  const params=new URLSearchParams({resource:'provider',app:'opencode',apiFormat:'openai_chat',
    name:'OpenToken '+model+' '+prefix,model,endpoint,apiKey:secret});
  return 'ccswitch://v1/import?'+params;
}
