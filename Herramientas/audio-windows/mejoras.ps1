# Activa/desactiva las "mejoras de audio" de un dispositivo, igual que el interruptor de Configuración.
# Uso: mejoras.ps1 -Accion leer|desactivar|activar -Ids <id1>,<id2>
param([string]$Accion = 'leer', [string[]]$Ids)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential)] public struct PKEY { public Guid fmtid; public uint pid; }
[StructLayout(LayoutKind.Explicit, Size = 24)] public struct PV { [FieldOffset(0)] public ushort vt; [FieldOffset(8)] public uint ui; }
[Guid("f8679f50-850a-41cf-9c72-430f290290c8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IPolicyConfig {
  int GetMixFormat(); int GetDeviceFormat(); int ResetDeviceFormat(); int SetDeviceFormat();
  int GetProcessingPeriod(); int SetProcessingPeriod(); int GetShareMode(); int SetShareMode();
  [PreserveSig] int GetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string id, int fx, ref PKEY key, out PV val);
  [PreserveSig] int SetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string id, int fx, ref PKEY key, ref PV val);
}
[ComImport, Guid("870af99c-171d-4f9e-af0d-e63df40c2bc9")] public class PolicyConfigClient {}
public static class Fx {
  static PKEY K() { var k = new PKEY(); k.fmtid = new Guid("1da5d803-d492-4edd-8c23-e0c0ffee7f0e"); k.pid = 5; return k; }
  public static string Get(string id) { var pc = (IPolicyConfig)new PolicyConfigClient(); var k = K(); PV v; int hr = pc.GetPropertyValue(id, 1, ref k, out v); return hr != 0 ? "hr=0x" + hr.ToString("X") : (v.vt == 0 ? "sin valor" : v.ui.ToString()); }
  public static int Set(string id, uint val) { var pc = (IPolicyConfig)new PolicyConfigClient(); var k = K(); var v = new PV(); v.vt = 19; v.ui = val; return pc.SetPropertyValue(id, 1, ref k, ref v); }
}
'@
foreach ($id in $Ids) {
  if ($Accion -eq 'desactivar') { $hr = [Fx]::Set($id, 1); "$id -> desactivar hr=0x$($hr.ToString('X'))" }
  elseif ($Accion -eq 'activar') { $hr = [Fx]::Set($id, 0); "$id -> activar hr=0x$($hr.ToString('X'))" }
  "$id  sin-mejoras = $([Fx]::Get($id))"
}
