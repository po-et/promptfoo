"""Run from the Promptfoo checkout: python /path/to/verify-sdk.py baseline|fixed."""
import asyncio
import json
import socket
import sys
from collections import Counter
from importlib.metadata import version
from pathlib import Path
from uuid import uuid4

import httpx
import uvicorn
from a2a.client.card_resolver import A2ACardResolver
from a2a.client.transports.rest import RestTransport
from a2a.server.apps.rest.fastapi_app import A2ARESTFastAPIApplication
from a2a.types import (
    AgentCapabilities, AgentCard, Message, MessageSendParams, Part, Role,
    Task, TaskQueryParams, TaskState, TaskStatus, TextPart,
)


def message(role, text):
    return Message(role=role, message_id=str(uuid4()), parts=[Part(TextPart(text=text))])


def content(msg, role):
    assert msg.role == role and msg.message_id
    assert len(msg.parts) == 1 and isinstance(msg.parts[0].root, TextPart)
    return msg.parts[0].root.text


class Echo:
    """The official RESTHandler decodes the protobuf before calling these methods."""
    def __init__(self):
        self.decoded = []
        self.tasks = {}

    def read(self, params):
        text = content(params.message, Role.user)
        self.decoded.append(text)
        return text

    async def on_message_send(self, params, context):
        text = self.read(params)
        if text.endswith('-poll'):
            task_id = 'task-' + text
            self.tasks[task_id] = text
            return Task(id=task_id, context_id='context-' + text,
                        status=TaskStatus(state=TaskState.working))
        return message(Role.agent, 'reply: ' + text)

    async def on_message_send_stream(self, params, context):
        yield message(Role.agent, 'reply: ' + self.read(params))

    async def on_get_task(self, params, context):
        text = self.tasks[params.id]
        return Task(id=params.id, context_id='context-' + text,
                    status=TaskStatus(state=TaskState.completed,
                                      message=message(Role.agent, 'reply: ' + text)))


class ObserveHTTP:
    """Record only the generated fixture traffic; do not alter the SDK's body stream."""
    def __init__(self, app, calls):
        self.app, self.calls = app, calls

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        call = {'method': scope['method'], 'path': scope['path']}
        self.calls.append(call)
        chunks = bytearray()

        async def observed_receive():
            item = await receive()
            if item['type'] == 'http.request':
                chunks.extend(item.get('body', b''))
                if not item.get('more_body') and chunks:
                    call['json'] = json.loads(chunks)
            return item

        async def observed_send(item):
            if item['type'] == 'http.response.start':
                call['status'] = item['status']
            await send(item)

        return await self.app(scope, observed_receive, observed_send)


async def independent_client(url):
    async with httpx.AsyncClient(timeout=5.0, trust_env=False) as client:
        card = await A2ACardResolver(client, url).get_agent_card()
        assert card.protocol_version == '0.3.0' and card.preferred_transport == 'HTTP+JSON'
        transport = RestTransport(client, agent_card=card)
        requests = {s: MessageSendParams(message=message(Role.user, 'sdk-' + s))
                    for s in ('send', 'stream', 'poll')}
        reply = await transport.send_message(requests['send'])
        assert content(reply, Role.agent) == 'reply: sdk-send'
        events = [e async for e in transport.send_message_streaming(requests['stream'])]
        assert [content(e, Role.agent) for e in events] == ['reply: sdk-stream']
        working = await transport.send_message(requests['poll'])
        assert working.status.state == TaskState.working
        finished = await transport.get_task(TaskQueryParams(id=working.id))
        assert finished.status.state == TaskState.completed
        assert content(finished.status.message, Role.agent) == 'reply: sdk-poll'


CARD = '/.well-known/agent-card.json'


def expected_routes(prefix, cards):
    return Counter({('GET', CARD, 200): cards,
                    ('POST', '/v1/message:send', 200): 2,
                    ('POST', '/v1/message:stream', 200): 1,
                    ('GET', '/v1/tasks/task-' + prefix + '-poll', 200): 1})


def routes(calls):
    return Counter((c['method'], c['path'], c['status']) for c in calls)


async def main(mode):
    sdk = version('a2a-sdk')
    assert sdk == '0.3.16', sdk
    listener = socket.socket()
    listener.bind(('127.0.0.1', 0))
    url = 'http://127.0.0.1:' + str(listener.getsockname()[1])
    card = AgentCard(name='Loopback echo', description='SDK interoperability test',
                     url=url, preferred_transport='HTTP+JSON',
                     capabilities=AgentCapabilities(streaming=True), skills=[],
                     default_input_modes=['text/plain'], default_output_modes=['text/plain'],
                     version='1')
    echo, calls = Echo(), []
    app = A2ARESTFastAPIApplication(card, echo).build()
    server = uvicorn.Server(uvicorn.Config(ObserveHTTP(app, calls), log_level='warning'))
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        async with asyncio.timeout(10):
            while not server.started:
                if serving.done():
                    await serving
                    raise RuntimeError('SDK server stopped during startup')
                await asyncio.sleep(0.01)
        await asyncio.wait_for(independent_client(url), 15)
        print(json.dumps({'sdk': sdk, 'control': calls, 'decoded': echo.decoded}), flush=True)
        assert routes(calls) == expected_routes('sdk', 1)
        assert echo.decoded == ['sdk-send', 'sdk-stream', 'sdk-poll']
        calls.clear()
        echo.decoded.clear()
        script = Path(__file__).resolve().with_name('verify-public.mjs')
        process = await asyncio.create_subprocess_exec('node', '--import', 'tsx',
                                                      str(script), mode, url)
        try:
            code = await asyncio.wait_for(process.wait(), 120)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        print(json.dumps({'mode': mode, 'requests': calls, 'decoded': echo.decoded}), flush=True)
        assert code == 0, 'Promptfoo evaluation assertions failed'
        if mode == 'fixed':
            assert routes(calls) == expected_routes('promptfoo', 3)
            assert echo.decoded == ['promptfoo-send', 'promptfoo-stream', 'promptfoo-poll']
        else:
            assert routes(calls) == Counter({('GET', CARD, 200): 3,
                                              ('POST', '/message:send', 404): 2,
                                              ('POST', '/message:stream', 404): 1})
            assert not echo.decoded
    finally:
        server.should_exit = True
        await serving
        listener.close()


if __name__ == '__main__':
    if len(sys.argv) != 2 or sys.argv[1] not in {'baseline', 'fixed'}:
        raise SystemExit('usage: python verify-sdk.py baseline|fixed')
    asyncio.run(main(sys.argv[1]))
