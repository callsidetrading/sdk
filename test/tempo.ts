import { Challenge } from 'mppx';
import { createClient, custom, numberToHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { tempo } from 'viem/tempo/chains';
import { ousd } from 'viem/tokens';

export function tempoWallet() {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = createClient({
    chain: tempo,
    transport: custom(
      {
        async request({ method }: { method: string }) {
          if (method === 'eth_chainId') return numberToHex(tempo.id);
          if (method === 'eth_fillTransaction')
            return { tx: { gas: '0x30000', maxFeePerGas: '0x10', maxPriorityFeePerGas: '0x1' } };
          throw new Error(`Unexpected RPC method: ${method}`);
        },
      },
      { retryCount: 0 },
    ),
  });
  return { account, client };
}

export function challenge(request: Record<string, unknown> = {}) {
  return Challenge.serialize({
    id: crypto.randomUUID(),
    realm: 'openrouter.ai',
    method: 'tempo',
    intent: 'charge',
    expires: new Date(Date.now() + 600_000).toISOString(),
    request: {
      amount: '10500000',
      currency: ousd(tempo.id).address,
      recipient: '0x0000000000000000000000000000000000000001',
      methodDetails: { chainId: tempo.id, supportedModes: ['pull'], feePayer: true },
      ...request,
    },
  });
}

export function offer(request?: Record<string, unknown>) {
  return new Response(null, { status: 402, headers: { 'WWW-Authenticate': challenge(request) } });
}
