import { useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Loader2, CheckCircle2, Key } from 'lucide-react';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useDepartments } from '@/hooks/useDepartments';

export interface ZernioAccount {
  id: string;
  name: string;
  phone: string;
  isActive: boolean;
  qualityRating?: string;
}

interface ZernioConnectProps {
  open: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

type Step = 'key' | 'account' | 'success';

async function callZernioConnect(body: Record<string, unknown>) {
  const { data: session } = await supabase.auth.getSession();
  if (!session.session) throw new Error('Você precisa estar logado');
  const res = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/zernio-connect`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.session.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.success === false) throw new Error(data?.error || 'Erro ao falar com o Zernio');
  return data;
}

export function ZernioConnect({ open, onClose, onSuccess }: ZernioConnectProps) {
  const [step, setStep] = useState<Step>('key');
  const [apiKey, setApiKey] = useState('');
  const [accounts, setAccounts] = useState<ZernioAccount[]>([]);
  const [accountId, setAccountId] = useState('');
  const [channelName, setChannelName] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [loading, setLoading] = useState(false);
  const queryClient = useQueryClient();
  const { data: departments = [] } = useDepartments();

  const reset = () => {
    setStep('key');
    setApiKey('');
    setAccounts([]);
    setAccountId('');
    setChannelName('');
    setDepartmentId('');
    setLoading(false);
  };

  const handleClose = () => {
    reset();
    onClose();
  };

  const loadAccounts = async () => {
    if (!apiKey.trim()) {
      toast.error('Cole a chave de API do Zernio');
      return;
    }
    setLoading(true);
    try {
      const data = await callZernioConnect({ action: 'list_accounts', apiKey: apiKey.trim() });
      const list: ZernioAccount[] = data.accounts || [];
      if (list.length === 0) {
        toast.error('Nenhum número de WhatsApp conectado nesta conta do Zernio');
        return;
      }
      setAccounts(list);
      setAccountId(list[0].id);
      setChannelName(list[0].name || 'WhatsApp Oficial (Zernio)');
      setStep('account');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const connect = async () => {
    if (!accountId || !channelName.trim()) {
      toast.error('Escolha o número e dê um nome ao canal');
      return;
    }
    setLoading(true);
    try {
      await callZernioConnect({
        action: 'connect',
        apiKey: apiKey.trim(),
        accountId,
        channelName: channelName.trim(),
        departmentId: departmentId || null,
      });
      queryClient.invalidateQueries({ queryKey: ['channels'] });
      queryClient.invalidateQueries({ queryKey: ['cloudapi-configs'] });
      toast.success('Canal do Zernio conectado!');
      setStep('success');
      onSuccess();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && handleClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Canal Oficial via Zernio</DialogTitle>
          <DialogDescription>
            Use um número de WhatsApp (API oficial) que já está conectado no Zernio.
          </DialogDescription>
        </DialogHeader>

        {step === 'key' && (
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="zernioKey" className="flex items-center gap-1">
                <Key className="h-3.5 w-3.5" /> Chave de API do Zernio *
              </Label>
              <Input
                id="zernioKey"
                type="password"
                autoComplete="off"
                placeholder="sk_..."
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                No Zernio: Settings → API Keys. A chave fica guardada só no servidor do CRM.
              </p>
            </div>
            <Button className="w-full" onClick={loadAccounts} disabled={loading}>
              {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Buscar números
            </Button>
          </div>
        )}

        {step === 'account' && (
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>Número *</Label>
              <Select
                value={accountId}
                onValueChange={(v) => {
                  setAccountId(v);
                  const acc = accounts.find((a) => a.id === v);
                  if (acc?.name) setChannelName(acc.name);
                }}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Escolha o número" />
                </SelectTrigger>
                <SelectContent>
                  {accounts.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.name || 'WhatsApp'} {a.phone ? `· ${a.phone}` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="zernioChannelName">Nome do canal *</Label>
              <Input
                id="zernioChannelName"
                value={channelName}
                onChange={(e) => setChannelName(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label>Departamento (opcional)</Label>
              <Select value={departmentId} onValueChange={setDepartmentId}>
                <SelectTrigger>
                  <SelectValue placeholder="Selecione um departamento" />
                </SelectTrigger>
                <SelectContent>
                  {departments.map((d) => (
                    <SelectItem key={d.id} value={d.id}>
                      {d.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" className="flex-1" onClick={() => setStep('key')} disabled={loading}>
                Voltar
              </Button>
              <Button className="flex-1" onClick={connect} disabled={loading}>
                {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Conectar
              </Button>
            </div>
          </div>
        )}

        {step === 'success' && (
          <div className="space-y-4 text-center">
            <CheckCircle2 className="mx-auto h-10 w-10 text-green-600" />
            <p className="text-sm">
              Pronto. As mensagens desse número já chegam no CRM e as respostas saem pelo Zernio.
              O webhook foi configurado automaticamente.
            </p>
            <Button className="w-full" onClick={handleClose}>
              Fechar
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
