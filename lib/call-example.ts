export type ExampleLanguage = 'cURL'|'Python'|'PowerShell';
type ExampleRate = {model:string;maxOutputTokens:number;streaming:boolean};

export function callExample(endpoint:string,rate:ExampleRate,language:ExampleLanguage,wantStream:boolean) {
  const url=endpoint+'/chat/completions';
  const limit=Math.min(64,rate.maxOutputTokens);
  const streaming=wantStream && rate.streaming && language!=='PowerShell';
  const message={role:'user',content:'Hello'};
  if(language==='PowerShell') return [
    '& {',
    '  $key = $env:OPENTOKEN_API_KEY',
    '  if (-not $key) {',
    "    $secret = Read-Host 'OpenToken API key' -AsSecureString",
    "    $key = [System.Net.NetworkCredential]::new('', $secret).Password",
    '  }',
    '  $headers = @{ Authorization = "Bearer $key" }',
    '  $body = @{',
    "    model = '"+rate.model.replaceAll("'","''")+"'",
    "    messages = @(@{ role = 'user'; content = 'Hello' })",
    '    max_completion_tokens = '+limit,
    '    stream = $false',
    '  } | ConvertTo-Json -Depth 4',
    "  $result = Invoke-RestMethod -Method Post -Uri '"+url.replaceAll("'","''")+"' `",
    "    -Headers $headers -ContentType 'application/json' -Body $body -ErrorAction Stop",
    '  $result.choices[0].message.content',
    '  "OpenToken request ID: $($result.id)"',
    '}',
  ].join('\n');
  if(language==='cURL'){
    const body=JSON.stringify({model:rate.model,messages:[message],max_completion_tokens:limit,stream:streaming,
      ...(streaming?{stream_options:{include_usage:true}}:{})});
    const quote=(s:string)=>"'"+s.replaceAll("'","'\"'\"'")+"'";
    return [
      '(',
      '  key=$OPENTOKEN_API_KEY',
      '  if [ -z "$key" ]; then',
      "    read -rsp 'OpenToken API key: ' key || exit 1",
      "    printf '\\n' >&2",
      '  fi',
      '  printf \'Authorization: Bearer %s\\n\' "$key" |',
      '    curl --silent --show-error --include'+(streaming?' --no-buffer':'')+' '+quote(url)+' \\',
      "      --header @- --header 'Content-Type: application/json' \\",
      '      --data-binary '+quote(body),
      ')',
    ].join('\n');
  }
  return [
    'import getpass, json, os',
    'from urllib.error import HTTPError',
    'from urllib.request import Request, urlopen',
    '',
    'key = os.environ.get("OPENTOKEN_API_KEY") or getpass.getpass("OpenToken API key: ")',
    'body = {',
    '    "model": '+JSON.stringify(rate.model)+',',
    '    "messages": [{"role": "user", "content": "Hello"}],',
    '    "max_completion_tokens": '+limit+',',
    ...(streaming?['    "stream": True,','    "stream_options": {"include_usage": True},']:['    "stream": False,']),
    '}',
    'request = Request('+JSON.stringify(url)+', data=json.dumps(body).encode(),',
    '                  headers={"Authorization": "Bearer "+key, "Content-Type": "application/json"})',
    'try:',
    '    with urlopen(request, timeout=120) as response:',
    '        print("OpenToken request ID:", response.headers["X-Request-Id"], flush=True)',
    ...(streaming?[
      '        for raw in response:',
      '            line = raw.decode("utf-8").strip()',
      '            if not line.startswith("data:"):',
      '                continue',
      '            data = line[5:].strip()',
      '            if data == "[DONE]":',
      '                print()',
      '                break',
      '            event = json.loads(data)',
      '            if "error" in event:',
      '                raise SystemExit(event["error"])',
      '            for choice in event.get("choices", []):',
      '                print(choice["delta"].get("content") or "", end="", flush=True)',
      '        else:',
      '            raise SystemExit("Stream interrupted. Check the bill using the request ID.")',
    ]:['        print(json.load(response)["choices"][0]["message"]["content"])']),
    'except HTTPError as error:',
    '    raise SystemExit(f"HTTP {error.code}: {error.read().decode()}")',
  ].join('\n');
}
