# Dev-only: makes the password-protected copy of the synthetic card statement (password: TEST1234).
import pypdf, pathlib
d = pathlib.Path(__file__).resolve().parent.parent / "test" / "fixtures"
r = pypdf.PdfReader(str(d / "idfc-card.pdf"))
w = pypdf.PdfWriter(clone_from=r)
w.encrypt(user_password="TEST1234", owner_password="OWNER-TEST", algorithm="AES-256")
with open(d / "idfc-card-locked.pdf", "wb") as f:
    w.write(f)
print("encrypted fixture written")
